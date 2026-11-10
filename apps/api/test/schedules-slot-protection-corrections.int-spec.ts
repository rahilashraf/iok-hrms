import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  SAFEGUARDING_CLASSIFICATION_NOTE,
  SLOT_CLASSIFICATION_REQUIRED_DETAIL,
} from '../src/scheduling/slot-safeguarding.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWithPermissions } from './support/access.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Batch 3.1B, owner decisions RM3-A (SM4) and RM3-C.
 *
 * RM3-A: the two Phase 2 paths that can make a Person age-protected (age reclassification;
 * a date-of-birth change in the protected details) refuse to leave them holding future
 * program-managed slots (`409 SLOT_CLASSIFICATION_REQUIRED`, nothing changed) unless the caller
 * asks to classify those slots organization-managed in the same transaction
 * (`slotResolution: CLASSIFY_ORGANIZATION`); the coordinated alternative is an organization
 * schedule manager classifying them first. The database refuses the end state at commit
 * whatever the path, and serializes corrections with duty writes.
 *
 * RM3-C: once a JOINT slot has started, a holder's later sub-interval duty can be cancelled as
 * the organization-scope exception.
 */
describe('age corrections and responsibility slots (RM3-A, RM3-C)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let w: ScopedWorld;
  const today = torontoToday();
  let masjidScheduler: Actor;
  let orgScheduler: Actor;
  let day = 30;
  const nextDate = () => addDays(today, day++);
  const ORG = { management: 'ORGANIZATION' } as const;

  const body = (cells: object[]) => ({
    programId: w.programs.masjid,
    from: today,
    to: addDays(today, 90),
    cells,
  });
  const cell = (
    localDate: string,
    seriesKey: string,
    holders: string[],
    extra: Record<string, unknown> = {},
  ) => ({
    localDate,
    seriesKey,
    localStartTime: '13:15',
    localEndTime: '13:45',
    holders: holders.map((assignmentId) => ({ assignmentId })),
    ...extra,
  });
  const adult = async () => {
    const person = await t.imamPerson(w.actors.owner);
    const e = await t.engagement(w.actors.owner, person, {
      kind: 'EMPLOYMENT',
      startDate: addDays(today, -30),
    });
    const a = await t.assignment(w.actors.owner, e.id, {
      positionId: w.positions.imam,
      programId: w.programs.masjid,
      startDate: addDays(today, -30),
    });
    return { person, assignment: a.id };
  };
  const personVersion = async (person: string) =>
    (
      t.ok(await t.call(w.actors.owner, 'get', `/people/${person}`), 200).body as {
        version: number;
      }
    ).version;
  const reclassify = async (
    actor: Actor,
    person: string,
    ageCategory: 'KNOWN_MINOR' | 'UNKNOWN' | 'KNOWN_ADULT',
    extra: Record<string, unknown> = {},
  ) =>
    t.call(actor, 'post', `/people/${person}/age-classification`, {
      version: await personVersion(person),
      ageCategory,
      reason: 'Synthetic age correction',
      ...extra,
    });
  const detailsVersion = async (person: string) =>
    (
      t.ok(await t.call(w.actors.owner, 'get', `/people/${person}/protected-details`), 200)
        .body as { version: number }
    ).version;
  const setDob = async (actor: Actor, person: string, dob: string, extra = {}) =>
    t.call(actor, 'put', `/people/${person}/protected-details`, {
      version: await detailsVersion(person),
      dateOfBirth: dob,
      reason: 'Synthetic date of birth correction',
      ...extra,
    });
  const management = async (slotId: string) =>
    (await prisma.responsibilitySlot.findUniqueOrThrow({ where: { id: slotId } })).management;
  /**
   * A started slot with the given holders, inserted directly (the timetable never creates
   * one): by default yesterday 19:30–20:00; or starting `startOffsetMinutes` from now. Each has
   * its own congregation key (I8).
   */
  const startedSlot = async (
    holders: { assignment: string; from?: string; to?: string }[],
    mode: 'SINGLE' | 'JOINT' = 'SINGLE',
    startOffsetMinutes: number | null = null,
    lengthMinutes = 30,
  ) => {
    const congregation = `c${randomUUID().slice(0, 8)}`;
    const slotId = randomUUID();
    const duties = holders.map(() => randomUUID());
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO responsibility_slots (id, program_id, series_key, congregation_key,
          local_date, local_start_time, local_end_time, start_at, end_at, holder_mode, updated_at)
        SELECT ${slotId}::uuid, ${w.programs.masjid}::uuid, 'salah:isha', ${congregation},
               (st AT TIME ZONE 'America/Toronto')::date,
               (st AT TIME ZONE 'America/Toronto')::time,
               ((st + make_interval(mins => ${lengthMinutes})) AT TIME ZONE 'America/Toronto')::time,
               st, st + make_interval(mins => ${lengthMinutes}), ${mode}::slot_holder_mode, now()
        FROM (SELECT CASE WHEN ${startOffsetMinutes}::int IS NULL
                          THEN ((organization_today() - 1) + time '19:30') AT TIME ZONE 'America/Toronto'
                          ELSE date_trunc('minute', now()) + make_interval(mins => ${startOffsetMinutes}::int)
                     END AS st) x`;
      await tx.$executeRaw`
        INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
          congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
          change_reason)
        SELECT id, revision, program_id, series_key, congregation_key, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               work_location_id, holder_mode, management, status, 'CREATED'
        FROM responsibility_slots WHERE id = ${slotId}::uuid`;
      for (const [i, h] of holders.entries()) {
        const id = duties[i] as string;
        const from = h.from ?? null;
        const to = h.to ?? null;
        await tx.$executeRaw`
          INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
            slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at,
            updated_at)
          SELECT ${id}::uuid, x.id, x.person_id, x.program_id, x.position_id, s.id, 'ONE_OFF',
                 s.local_date,
                 coalesce(${from}::time, s.local_start_time), coalesce(${to}::time, s.local_end_time),
                 CASE WHEN ${from}::time IS NULL THEN s.start_at
                      ELSE (s.local_date + ${from}::time) AT TIME ZONE 'America/Toronto' END,
                 CASE WHEN ${to}::time IS NULL THEN s.end_at
                      ELSE (s.local_date + ${to}::time) AT TIME ZONE 'America/Toronto' END,
                 now()
          FROM responsibility_slots s, assignments x
          WHERE s.id = ${slotId}::uuid AND x.id = ${h.assignment}::uuid`;
        await tx.$executeRaw`
          INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id,
            person_id, program_id, position_id, work_location_id, template_id, slot_id,
            succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
            end_day_offset, start_at, end_at, dst_flags, label, detached, status, self_prepared,
            change_reason)
          SELECT id, revision, assignment_id, person_id, program_id, position_id,
                 work_location_id, template_id, slot_id, succeeds_occurrence_id, origin,
                 local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
                 dst_flags, label, detached, status, self_prepared, 'CREATED'
          FROM shift_occurrences WHERE id = ${id}::uuid`;
      }
    });
    return { slotId, duties };
  };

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
    masjidScheduler = await scopedActor(
      app,
      'Synthetic Masjid Scheduler',
      await customRole(
        app,
        'Program Scheduler',
        ['schedules.read', 'schedules.manage', 'workforce.read'],
        ['PROGRAM'],
      ),
      'PROGRAM',
      w.programs.masjid,
    );
    orgScheduler = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      'Synthetic Org Scheduler',
    );
  });

  afterAll(async () => {
    expect(await t.violations()).toEqual([]);
    await app.close();
  });

  it('age reclassification: refused while future program-managed slots are held; resolved atomically on request', async () => {
    const a = await adult();
    const date = nextDate();
    const saved = await t.save(
      masjidScheduler,
      body([
        cell(date, 'salah:dhuhr', [a.assignment]),
        cell(date, 'salah:asr', [w.assignments.iMasjid, a.assignment], {
          localStartTime: '15:30',
          localEndTime: '16:00',
          holderMode: 'JOINT',
        }),
      ]),
    );
    const programSlots = saved.cells.map((c) => c.slotId as string);
    const orgSlot = (
      await t.save(w.actors.owner, body([cell(nextDate(), 'salah:fajr', [a.assignment], ORG)]))
    ).cells[0]?.slotId as string;
    const started = await startedSlot([{ assignment: a.assignment }]);
    const versionBefore = await personVersion(a.person);
    for (const category of ['KNOWN_MINOR', 'UNKNOWN'] as const) {
      const refused = t.problem(
        await reclassify(w.actors.owner, a.person, category),
        409,
        'SLOT_CLASSIFICATION_REQUIRED',
      );
      expect(refused.detail).toBe(SLOT_CLASSIFICATION_REQUIRED_DETAIL);
    }
    expect(await personVersion(a.person)).toBe(versionBefore);
    for (const id of programSlots) expect(await management(id)).toBe('PROGRAM');
    // The safeguarding officer resolves it in one change.
    t.ok(
      await reclassify(w.actors.safeguarding, a.person, 'KNOWN_MINOR', {
        slotResolution: 'CLASSIFY_ORGANIZATION',
      }),
      200,
    );
    for (const id of programSlots) expect(await management(id)).toBe('ORGANIZATION');
    expect(await management(orgSlot)).toBe('ORGANIZATION');
    expect(await management(started.slotId)).toBe('PROGRAM');
    const revisions = await prisma.responsibilitySlotRevision.findMany({
      where: { slotId: { in: programSlots }, management: 'ORGANIZATION' },
      select: { reasonNote: true, changeReason: true, actorUserId: true },
    });
    expect(revisions).toHaveLength(2);
    expect(
      revisions.every(
        (r) =>
          r.changeReason === 'EDITED' &&
          r.reasonNote === SAFEGUARDING_CLASSIFICATION_NOTE &&
          r.actorUserId === w.actors.safeguarding.user.id,
      ),
    ).toBe(true);
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.person.age_reclassified', subjectId: a.person },
      orderBy: { id: 'desc' },
    });
    expect((event.details as { classifiedSlots: string[] }).classifiedSlots.sort()).toEqual(
      [...programSlots].sort(),
    );
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'schedule.slot.changed',
          subjectId: { in: programSlots },
          details: { path: ['cause'], equals: 'age_correction' },
        },
      }),
    ).toBe(2);
    // The program manager now sees organization-managed slots, never the protected holder.
    const grid = await t.read(
      masjidScheduler,
      `programId=${w.programs.masjid}&from=${date}&to=${date}`,
    );
    for (const s of grid.slots.filter((x) => programSlots.includes(x.slotId))) {
      expect(s.management).toBe('ORGANIZATION');
      expect(s.holders.map((h) => h.assignmentId)).not.toContain(a.assignment);
    }
    expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toEqual([]);
  });

  it('date-of-birth correction: the same guard and resolution', async () => {
    const a = await adult();
    const date = nextDate();
    const slotId = (
      await t.save(masjidScheduler, body([cell(date, 'salah:dhuhr', [a.assignment])]))
    ).cells[0]?.slotId as string;
    const minorDob = addDays(today, -365 * 10);
    t.problem(
      await setDob(w.actors.owner, a.person, minorDob),
      409,
      'SLOT_CLASSIFICATION_REQUIRED',
    );
    expect(await management(slotId)).toBe('PROGRAM');
    t.ok(
      await setDob(w.actors.owner, a.person, minorDob, { slotResolution: 'CLASSIFY_ORGANIZATION' }),
      200,
    );
    expect(await management(slotId)).toBe('ORGANIZATION');
    // An adult date of birth never needs a resolution (protection only decreases).
    t.ok(await setDob(w.actors.owner, (await adult()).person, '1980-01-01'), 200);
  });

  it('no resolution is needed without affected slots, or after a coordinated classification', async () => {
    // No slots at all; only organization-managed slots; only a started program slot.
    const none = await adult();
    t.ok(await reclassify(w.actors.owner, none.person, 'UNKNOWN'), 200);
    const orgOnly = await adult();
    await t.save(
      w.actors.owner,
      body([cell(nextDate(), 'salah:dhuhr', [orgOnly.assignment], ORG)]),
    );
    t.ok(await reclassify(w.actors.owner, orgOnly.person, 'KNOWN_MINOR'), 200);
    const startedOnly = await adult();
    await startedSlot([{ assignment: startedOnly.assignment }]);
    t.ok(await reclassify(w.actors.owner, startedOnly.person, 'KNOWN_MINOR'), 200);
    // Coordinated workflow: an organization schedule manager classifies the series first.
    const a = await adult();
    const date = nextDate();
    await t.save(masjidScheduler, body([cell(date, 'salah:dhuhr', [a.assignment])]));
    t.problem(
      await reclassify(w.actors.owner, a.person, 'UNKNOWN'),
      409,
      'SLOT_CLASSIFICATION_REQUIRED',
    );
    await t.save(orgScheduler, body([cell(date, 'salah:dhuhr', [a.assignment], ORG)]));
    t.ok(await reclassify(w.actors.owner, a.person, 'UNKNOWN'), 200);
  });

  it('only age-correction authority uses the workflow; nothing leaks to schedulers', async () => {
    const a = await adult();
    await t.save(masjidScheduler, body([cell(nextDate(), 'salah:dhuhr', [a.assignment])]));
    for (const actor of [masjidScheduler, orgScheduler]) {
      const res = await reclassify(actor, a.person, 'UNKNOWN', {
        slotResolution: 'CLASSIFY_ORGANIZATION',
      });
      expect([403, 404]).toContain(res.status);
      expect(res.text).not.toContain('slot');
    }
    // The resolution field alone is not a change.
    t.problem(
      await t.call(w.actors.owner, 'put', `/people/${a.person}/protected-details`, {
        version: await detailsVersion(a.person),
        reason: 'Synthetic',
        slotResolution: 'CLASSIFY_ORGANIZATION',
      }),
      400,
      'VALIDATION_FAILED',
    );
  });

  it('the database refuses the end state for any other path (direct SQL)', async () => {
    const a = await adult();
    await t.save(masjidScheduler, body([cell(nextDate(), 'salah:dhuhr', [a.assignment])]));
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('iok.allow_age_reclassification', 'on', true)`;
        await tx.$executeRaw`UPDATE persons SET age_category = 'UNKNOWN', version = version + 1
                             WHERE id = ${a.person}::uuid`;
      }),
    ).rejects.toThrow(/slot_management/);
    await expect(
      prisma.$executeRaw`UPDATE person_protected_details SET date_of_birth = ${addDays(today, -400)}::date
                         WHERE person_id = ${a.person}::uuid`,
    ).rejects.toThrow(/slot_management/);
    expect((await prisma.person.findUniqueOrThrow({ where: { id: a.person } })).ageCategory).toBe(
      'KNOWN_ADULT',
    );
  });

  it('a correction and a concurrent placement never both commit (rounds without and with a resolution)', async () => {
    for (let round = 0; round < 12; round++) {
      const a = await adult();
      const date = nextDate();
      const withResolution = round % 2 === 1;
      const [placed, corrected] = await Promise.all([
        t.put(masjidScheduler, body([cell(date, 'salah:dhuhr', [a.assignment])])),
        reclassify(
          w.actors.safeguarding,
          a.person,
          'KNOWN_MINOR',
          withResolution ? { slotResolution: 'CLASSIFY_ORGANIZATION' } : {},
        ),
      ]);
      const outcome = `${placed.status}/${corrected.status}`;
      if (withResolution) {
        // Correction always succeeds; the placement either came first (then classified) or
        // was refused because the Person was already protected.
        expect(['200/200', '400/200', '404/200']).toContain(outcome);
      } else {
        expect(['200/409', '400/200', '404/200']).toContain(outcome);
      }
      if (placed.status === 200 && corrected.status === 200) {
        const slotId = (JSON.parse(placed.text) as { cells: { slotId: string }[] }).cells[0]
          ?.slotId as string;
        expect(await management(slotId)).toBe('ORGANIZATION');
      }
      if (corrected.status === 409) {
        expect(
          (await prisma.person.findUniqueOrThrow({ where: { id: a.person } })).ageCategory,
        ).toBe('KNOWN_ADULT');
      }
      expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toEqual([]);
    }
  });

  it('a date-of-birth correction and a concurrent placement never both commit', async () => {
    for (let round = 0; round < 8; round++) {
      const a = await adult();
      const date = nextDate();
      const version = await detailsVersion(a.person);
      const [placed, corrected] = await Promise.all([
        t.put(masjidScheduler, body([cell(date, 'salah:dhuhr', [a.assignment])])),
        t.call(w.actors.owner, 'put', `/people/${a.person}/protected-details`, {
          version,
          dateOfBirth: addDays(today, -365 * 12),
          reason: 'Synthetic date of birth correction',
        }),
      ]);
      expect(['200/409', '400/200', '404/200']).toContain(`${placed.status}/${corrected.status}`);
      expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toEqual([]);
    }
  });

  it('review F1: a Person already protected and holding such a slot (earlier data) is never stuck', async () => {
    // A minor holding a future program-managed slot: only reachable by data from before the
    // rule, created here with the slot check disabled for one insert (table owner, test only).
    const minor = await t.imamPerson(w.actors.owner, 'KNOWN_MINOR');
    const e = await t.engagement(w.actors.safeguarding, minor, {
      kind: 'VOLUNTEER',
      startDate: addDays(today, -30),
    });
    const assignment = (
      await t.assignment(w.actors.safeguarding, e.id, {
        positionId: w.positions.helper,
        programId: w.programs.masjid,
        startDate: addDays(today, -30),
      })
    ).id;
    const slotId = (await t.save(masjidScheduler, body([cell(nextDate(), 'salah:dhuhr', [])])))
      .cells[0]?.slotId as string;
    // Disable, insert, re-enable in separate transactions (pending deferred events forbid
    // ALTER TABLE in the inserting one); files run serially, so nothing else writes meanwhile.
    await prisma.$executeRawUnsafe(
      'ALTER TABLE shift_occurrences DISABLE TRIGGER shift_occurrences_slot_check',
    );
    await prisma.$transaction(async (tx) => {
      const id = randomUUID();
      await tx.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at,
          updated_at)
        SELECT ${id}::uuid, x.id, x.person_id, x.program_id, x.position_id, s.id, 'ONE_OFF',
               s.local_date, s.local_start_time, s.local_end_time, s.start_at, s.end_at, now()
        FROM responsibility_slots s, assignments x
        WHERE s.id = ${slotId}::uuid AND x.id = ${assignment}::uuid`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id,
          person_id, program_id, position_id, work_location_id, template_id, slot_id,
          succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, label, detached, status, self_prepared,
          change_reason)
        SELECT id, revision, assignment_id, person_id, program_id, position_id,
               work_location_id, template_id, slot_id, succeeds_occurrence_id, origin,
               local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
               dst_flags, label, detached, status, self_prepared, 'CREATED'
        FROM shift_occurrences WHERE id = ${id}::uuid`;
    });
    await prisma.$executeRawUnsafe(
      'ALTER TABLE shift_occurrences ENABLE TRIGGER shift_occurrences_slot_check',
    );
    expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toHaveLength(1);
    // A verification-only update is not a date-of-birth change: never blocked.
    t.ok(
      await t.call(w.actors.owner, 'put', `/people/${minor}/protected-details`, {
        version: await detailsVersion(minor),
        ageVerification: { status: 'VERIFIED', method: 'DOCUMENT_SIGHTED' },
        reason: 'Synthetic verification',
      }),
      200,
    );
    // A category correction: refused without, and completed with, the resolution.
    t.problem(
      await reclassify(w.actors.safeguarding, minor, 'UNKNOWN'),
      409,
      'SLOT_CLASSIFICATION_REQUIRED',
    );
    t.ok(
      await reclassify(w.actors.safeguarding, minor, 'UNKNOWN', {
        slotResolution: 'CLASSIFY_ORGANIZATION',
      }),
      200,
    );
    expect(await management(slotId)).toBe('ORGANIZATION');
    expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toEqual([]);
  });

  it('RM3-C: a later JOINT holder duty in a started slot is cancelled only as the organization exception', async (ctx) => {
    const a = await adult();
    const b = await adult();
    // A JOINT slot that started 10 minutes ago and lasts 3 hours; B's part starts in 2 hours.
    const startedAt = new Date(Date.now() - 10 * 60_000);
    const later = new Date(startedAt.getTime() + 130 * 60_000);
    const toronto = (d: Date) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/Toronto',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(d);
    const endOfSlot = new Date(startedAt.getTime() + 180 * 60_000);
    // Skip near local midnight, where the slot would cross the date (a salah slot never does).
    if (toronto(endOfSlot) < toronto(startedAt)) {
      ctx.skip();
      return;
    }
    const slot = await startedSlot(
      [{ assignment: a.assignment }, { assignment: b.assignment, from: toronto(later) }],
      'JOINT',
      -10,
      180,
    );
    const laterDuty = slot.duties[1] as string;
    const duty = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: laterDuty } });
    expect(duty.startAt.getTime()).toBeGreaterThan(Date.now());
    const cancel = (actor: Actor, exception?: boolean) =>
      t.call(actor, 'post', `/schedules/occurrences/${laterDuty}/cancel`, {
        version: duty.version,
        reasonCategory: 'ABSENCE',
        reason: 'Synthetic absence',
        ...(exception ? { exception } : {}),
      });
    t.problem(await cancel(orgScheduler), 409, 'OCCURRENCE_STARTED');
    t.problem(await cancel(masjidScheduler, true), 403, 'FORBIDDEN');
    const done = t.ok(await cancel(orgScheduler, true), 200).body as { status: string };
    expect(done.status).toBe('CANCELLED');
    const rev = await prisma.shiftOccurrenceRevision.findFirstOrThrow({
      where: { occurrenceId: laterDuty, revision: 2 },
    });
    expect(rev).toMatchObject({ changeReason: 'CANCELLED', reasonNote: 'Synthetic absence' });
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'schedule.occurrence.cancelled', subjectId: laterDuty },
    });
    expect((audit.details as { exception: boolean }).exception).toBe(true);
  });
});
