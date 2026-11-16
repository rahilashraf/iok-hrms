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
import { PUBLICATION_SQL } from './support/schedule-sql.js';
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
      dhuhr(holders, {
        seriesKey: 'salah:isha',
        localStartTime: '19:30',
        localEndTime: '20:00',
        management: 'ORGANIZATION',
      });
    // The Owner places U (unknown age: protected) as the Isha holder: an age-protected Person
    // may hold only an organization-managed slot (R-M3).
    const saved = await t.save(w.actors.owner, body([isha([w.assignments.uMasjid])]));
    const slotId = saved.cells[0]?.slotId as string;
    // A program manager without read_minors: the holder is neither named nor counted.
    const program = (await t.read(masjidScheduler, query())).slots.find((s) => s.slotId === slotId);
    // F3 (2): an organization-managed slot withholds `unstaffed` below organization scope.
    expect(program).toMatchObject({ holders: [], hiddenHolders: null, unstaffed: null });
    // An organization-wide manager without read_minors: counted, never named.
    const org = (await t.read(orgScheduler, query())).slots.find((s) => s.slotId === slotId);
    expect(org).toMatchObject({ holders: [], hiddenHolders: 1, unstaffed: false });
    // The program manager may not change an organization-managed slot, whoever holds it (R-M3;
    // see schedules-timetable-slot-management); the organization manager without read_minors
    // gets the generic D6 conflict. Resubmitting one's own view changes nothing.
    // Naming the protected holder is "not found".
    t.problem(
      await t.put(masjidScheduler, body([isha([w.assignments.iMasjid])])),
      403,
      'FORBIDDEN',
    );
    t.problem(await t.put(orgScheduler, body([isha([w.assignments.iMasjid])])), 409, 'CONFLICT');
    expect((await t.save(orgScheduler, body([isha([])]))).cells[0]?.outcome).toBe('UNCHANGED');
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

  it('F3 (2): an organization-managed slot withholds `unstaffed` below organization scope, staffed or not', async () => {
    // Batch 3.8: whatever the holders, a program manager reads `unstaffed: null` for an
    // organization-managed slot, so the value never changes when an age-protected holder
    // leaves the reader's view. Program-managed slots and organization readers are unchanged.
    const fajr = (holders: string[], management: 'ORGANIZATION' | 'PROGRAM') =>
      dhuhr(holders, {
        seriesKey: management === 'ORGANIZATION' ? 'salah:fajr' : 'salah:asr',
        localStartTime: management === 'ORGANIZATION' ? '05:30' : '15:30',
        localEndTime: management === 'ORGANIZATION' ? '06:00' : '16:00',
        management,
      });
    const saved = await t.save(
      w.actors.owner,
      body([fajr([w.assignments.iMasjid], 'ORGANIZATION'), fajr([], 'PROGRAM')]),
    );
    const [orgSlot, programSlot] = saved.cells.map((c) => c.slotId as string);
    const mine = await t.read(masjidScheduler, query());
    // Staffed by a holder the program manager may see: still withheld.
    expect(mine.slots.find((s) => s.slotId === orgSlot)).toMatchObject({
      management: 'ORGANIZATION',
      holders: [expect.objectContaining({ assignmentId: w.assignments.iMasjid })],
      unstaffed: null,
    });
    expect(mine.slots.find((s) => s.slotId === programSlot)).toMatchObject({
      management: 'PROGRAM',
      holders: [],
      unstaffed: true,
    });
    const org = await t.read(orgScheduler, query());
    expect(org.slots.find((s) => s.slotId === orgSlot)).toMatchObject({ unstaffed: false });
    expect(org.slots.find((s) => s.slotId === programSlot)).toMatchObject({ unstaffed: true });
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
  it('shows readers the published holder values, never a pending draft (review M1)', async () => {
    const asr = (start: string, end: string) =>
      dhuhr([w.assignments.iMasjid], {
        seriesKey: 'salah:jumuah',
        localStartTime: start,
        localEndTime: end,
      });
    const saved = await t.save(w.actors.owner, body([asr('10:00', '10:40')]));
    const slotId = saved.cells[0]?.slotId as string;
    const dutyId = saved.cells[0]?.added[0]?.occurrenceId as string;
    // Publish slot and duty directly (the publication engine is Batch 3.2): a PUBLISHED
    // revision whose interval becomes the published one.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE responsibility_slots SET status = 'PUBLISHED', revision = revision + 1,
        published_revision = revision + 1, version = version + 1 WHERE id = ${slotId}::uuid`;
      await tx.$executeRaw`INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id,
          series_key, congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, status, change_reason)
        SELECT id, revision, program_id, series_key, congregation_key, local_date, local_start_time,
               local_end_time, end_day_offset, start_at, end_at, dst_flags, work_location_id,
               holder_mode, status, 'EDITED' FROM responsibility_slots WHERE id = ${slotId}::uuid`;
      await tx.$executeRaw`UPDATE shift_occurrences SET status = 'PUBLISHED', revision = revision + 1,
        published_revision = revision + 1, published_start_at = start_at, published_end_at = end_at,
        published_live = true, version = version + 1 WHERE id = ${dutyId}::uuid`;
      await tx.$executeRaw`INSERT INTO shift_occurrence_revisions (occurrence_id, revision,
          assignment_id, person_id, program_id, position_id, work_location_id, template_id, slot_id,
          succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, label, detached, status, self_prepared,
          change_reason)
        SELECT id, revision, assignment_id, person_id, program_id, position_id, work_location_id,
               template_id, slot_id, succeeds_occurrence_id, origin, local_date, local_start_time,
               local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached, status,
               self_prepared, 'EDITED' FROM shift_occurrences WHERE id = ${dutyId}::uuid`;
      // Batch 3.2: a published revision must be backed by a publication item.
      await tx.$executeRawUnsafe(PUBLICATION_SQL, 'SLOT', slotId);
      await tx.$executeRawUnsafe(PUBLICATION_SQL, 'OCCURRENCE', dutyId);
    });
    // A manager now retimes the slot as a pending draft.
    await t.save(w.actors.owner, body([asr('10:30', '11:10')]));
    const reader = (await t.read(orgReader, query())).slots.find((x) => x.slotId === slotId);
    expect(reader).toMatchObject({
      view: 'published',
      localStartTime: '10:00',
      localEndTime: '10:40',
    });
    expect(reader?.holders).toEqual([
      expect.objectContaining({
        occurrenceId: dutyId,
        localStartTime: '10:00',
        localEndTime: '10:40',
        status: 'PUBLISHED',
      }),
    ]);
    const manager = (await t.read(w.actors.owner, query())).slots.find((x) => x.slotId === slotId);
    expect(manager).toMatchObject({ view: 'working', localStartTime: '10:30', pending: true });
    expect(manager?.holders[0]).toMatchObject({ localStartTime: '10:30', pending: true });
  });
});
