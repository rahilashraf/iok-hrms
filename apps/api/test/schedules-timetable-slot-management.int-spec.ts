import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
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
 * Batch 3.1B, owner decision R-M3 (option 2): organization-managed responsibility slots, and
 * the extension of D6 to single-duty cancellation.
 *
 * - The classification (`PROGRAM` | `ORGANIZATION`) is set explicitly, only with
 *   organization-scope working authority, and never derived from the holders.
 * - A program manager can change no organization-managed slot, whoever holds it: one refusal,
 *   identical with or without a protected holder (no oracle).
 * - An age-protected Person (minor or unknown age) may hold only an organization-managed slot,
 *   in the API and in the database; so a program manager never faces a hidden holder in a
 *   program-managed slot (except after a later age-data correction: residual, reported by I9P).
 * - Slot duties are not cancelled on their own; a started one only as the 3.1A
 *   organization-scope exception.
 * Synthetic world of TEST-AND-ACCEPTANCE-PLAN §2 (U: unknown age).
 */
describe('timetable: organization-managed slots (R-M3)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let w: ScopedWorld;
  const today = torontoToday();
  let masjidScheduler: Actor;
  /** Program-scoped scheduler WITH workforce.read_minors on the Masjid. */
  let masjidSafeguarding: Actor;
  let schoolScheduler: Actor;
  /** Organization-scope scheduler without read_minors. */
  let orgScheduler: Actor;
  let minorAssignment: string;
  let day = 40;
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
  const slotOf = async (actor: Actor, date: string, seriesKey: string) =>
    (
      await t.read(
        actor,
        `programId=${w.programs.masjid}&from=${date}&to=${date}&seriesKeys=${seriesKey}`,
      )
    ).slots[0];
  /** Slots, duties and both revision tables of the Masjid program. */
  const fingerprint = async () => {
    const rows = await prisma.$queryRaw<{ fp: string }[]>`
      SELECT md5(coalesce((SELECT string_agg(concat_ws('|', s.id, s.status, s.revision,
                 s.management, s.holder_mode, s.start_at), ',' ORDER BY s.id)
               FROM responsibility_slots s WHERE s.program_id = ${w.programs.masjid}::uuid), '')
        || coalesce((SELECT string_agg(concat_ws('|', o.id, o.status, o.revision), ','
                 ORDER BY o.id)
               FROM shift_occurrences o WHERE o.program_id = ${w.programs.masjid}::uuid), '')
        || (SELECT count(*) FROM responsibility_slot_revisions r JOIN responsibility_slots s
              ON s.id = r.slot_id WHERE s.program_id = ${w.programs.masjid}::uuid)::text
        || (SELECT count(*) FROM shift_occurrence_revisions r JOIN shift_occurrences o
              ON o.id = r.occurrence_id WHERE o.program_id = ${w.programs.masjid}::uuid)::text)
        AS fp`;
    return rows[0]?.fp;
  };
  const strip = (res: request.Response) => {
    const {
      correlationId: _c,
      instance: _i,
      ...rest
    } = JSON.parse(res.text) as Record<string, unknown>;
    return rest;
  };
  const adultAssignment = async () => {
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
    const safeguardingScheduler = await customRole(
      app,
      'Program Safeguarding Scheduler',
      ['schedules.read', 'schedules.manage', 'workforce.read', 'workforce.read_minors'],
      ['PROGRAM'],
    );
    masjidScheduler = await scopedActor(
      app,
      'Synthetic Masjid Scheduler',
      scheduler,
      'PROGRAM',
      w.programs.masjid,
    );
    masjidSafeguarding = await scopedActor(
      app,
      'Synthetic Masjid Safeguarding Scheduler',
      safeguardingScheduler,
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
    orgScheduler = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      'Synthetic Org Scheduler',
    );
    const minor = await t.imamPerson(w.actors.owner, 'KNOWN_MINOR');
    const e = await t.engagement(w.actors.safeguarding, minor, {
      kind: 'VOLUNTEER',
      startDate: addDays(today, -30),
    });
    minorAssignment = (
      await t.assignment(w.actors.safeguarding, e.id, {
        positionId: w.positions.helper,
        programId: w.programs.masjid,
        startDate: addDays(today, -30),
      })
    ).id;
  });

  afterAll(async () => {
    expect(await t.violations()).toEqual([]);
    await app.close();
  });

  it('only organization-scope managers set or change the classification', async () => {
    const date = nextDate();
    // A new slot is program-managed unless stated.
    const plain = await t.save(masjidScheduler, body([cell(date, 'salah:dhuhr', [])]));
    expect((await slotOf(masjidScheduler, date, 'salah:dhuhr'))?.management).toBe('PROGRAM');
    // A program manager may neither create an organization-managed slot nor reclassify one.
    const before = await fingerprint();
    for (const cells of [
      [cell(date, 'salah:asr', [], ORG)],
      [cell(date, 'salah:dhuhr', [], ORG)],
    ]) {
      t.problem(await t.put(masjidScheduler, body(cells)), 403, 'FORBIDDEN');
    }
    // The program-scoped safeguarding scheduler is no organization manager either.
    t.problem(
      await t.put(masjidSafeguarding, body([cell(date, 'salah:dhuhr', [], ORG)])),
      403,
      'FORBIDDEN',
    );
    expect(await fingerprint()).toBe(before);
    expect(
      await prisma.auditEvent.count({
        where: {
          actorUserId: masjidScheduler.user.id,
          action: 'access.denied',
          details: { path: ['where'], equals: 'timetable:organization_managed' },
        },
      }),
    ).toBe(2);
    // An organization manager (no read_minors needed) classifies and declassifies; each is a
    // slot revision with the classification in its snapshot.
    const slotId = plain.cells[0]?.slotId as string;
    await t.save(orgScheduler, body([cell(date, 'salah:dhuhr', [], ORG)]));
    expect((await slotOf(masjidScheduler, date, 'salah:dhuhr'))?.management).toBe('ORGANIZATION');
    await t.save(orgScheduler, body([cell(date, 'salah:dhuhr', [], { management: 'PROGRAM' })]));
    const revisions = await prisma.responsibilitySlotRevision.findMany({
      where: { slotId },
      orderBy: { revision: 'asc' },
      select: { management: true },
    });
    expect(revisions.map((r) => r.management)).toEqual(['PROGRAM', 'ORGANIZATION', 'PROGRAM']);
  });

  it('program managers cannot change an organization-managed slot, whoever holds it (SINGLE and JOINT)', async () => {
    const adult = await adultAssignment();
    // Four organization-managed slots: empty, adult holder, protected holder (unknown age),
    // and JOINT with an adult and a minor.
    const date = nextDate();
    const slots = {
      empty: cell(date, 'salah:fajr', [], {
        localStartTime: '05:30',
        localEndTime: '06:00',
        ...ORG,
      }),
      adult: cell(date, 'salah:dhuhr', [adult.assignment], ORG),
      protected: cell(date, 'salah:asr', [w.assignments.uMasjid], {
        localStartTime: '15:30',
        localEndTime: '16:00',
        ...ORG,
      }),
      joint: cell(date, 'salah:maghrib', [w.assignments.iMasjid, minorAssignment], {
        localStartTime: '17:00',
        localEndTime: '17:20',
        holderMode: 'JOINT',
        ...ORG,
      }),
    };
    await t.save(w.actors.owner, body(Object.values(slots)));
    // Resubmitting the program manager's own view of each is unchanged.
    const view = (c: ReturnType<typeof cell>, visible: string[]) => ({
      ...c,
      holders: visible.map((assignmentId) => ({ assignmentId })),
    });
    const own = await t.save(
      masjidScheduler,
      body([
        view(slots.empty, []),
        view(slots.adult, [adult.assignment]),
        view(slots.protected, []),
        view(slots.joint, [w.assignments.iMasjid]),
      ]),
    );
    expect(own.summary.unchanged).toBe(4);
    // Every change to any of them gets the same refusal: add, remove, retime, mode, cancel.
    const before = await fingerprint();
    const responses: { label: string; body: Record<string, unknown> }[] = [];
    for (const [name, c] of Object.entries(slots)) {
      const visible =
        name === 'adult' ? [adult.assignment] : name === 'joint' ? [w.assignments.iMasjid] : [];
      const changes = [
        view(c, [...visible, w.assignments.vMasjid].slice(-1)),
        view(c, []),
        { ...view(c, visible), localEndTime: c.localEndTime === '06:00' ? '06:05' : '20:59' },
        { ...view(c, visible), holderMode: name === 'joint' ? 'SINGLE' : 'JOINT' },
        { ...view(c, []), cancelled: true },
      ];
      for (const [n, change] of changes.entries()) {
        const res = await t.put(masjidScheduler, body([change]));
        // Removing every visible holder is no change where the caller sees none.
        if (visible.length > 0 || n !== 1) {
          t.problem(res, 403, 'FORBIDDEN');
          responses.push({ label: `${name}:${n}`, body: strip(res) });
        }
      }
    }
    expect(await fingerprint()).toBe(before);
    const reference = responses[0]?.body;
    for (const r of responses)
      expect({ label: r.label, ...r.body }).toEqual({ label: r.label, ...reference });
    expect(JSON.stringify(reference)).not.toMatch(/protected|minor|hidden|holders?\b/i);
    // The program manager's grid shows the classification, never a hint of protected holders.
    expect(await slotOf(masjidScheduler, date, 'salah:asr')).toMatchObject({
      management: 'ORGANIZATION',
      holders: [],
      hiddenHolders: null,
    });
  });

  it('an age-protected Person may hold only an organization-managed slot (minor and unknown age)', async () => {
    const date = nextDate();
    const before = await fingerprint();
    for (const [actor, holders, mode] of [
      [w.actors.owner, [w.assignments.uMasjid], 'SINGLE'],
      [w.actors.owner, [minorAssignment], 'SINGLE'],
      [w.actors.owner, [w.assignments.iMasjid, minorAssignment], 'JOINT'],
      [masjidSafeguarding, [minorAssignment], 'SINGLE'],
    ] as const) {
      const problem = t.problem(
        await t.put(actor, body([cell(date, 'salah:isha', [...holders], { holderMode: mode })])),
        400,
        'VALIDATION_FAILED',
      );
      expect(problem.errors?.[0]?.message).toBe(
        'an age-protected Person may hold only an organization-managed slot',
      );
    }
    expect(await fingerprint()).toBe(before);
    // In an organization-managed slot the Owner may place them; turning that slot back into a
    // program-managed one is refused while a protected Person holds it.
    await t.save(w.actors.owner, body([cell(date, 'salah:isha', [minorAssignment], ORG)]));
    t.problem(
      await t.put(
        w.actors.owner,
        body([cell(date, 'salah:isha', [minorAssignment], { management: 'PROGRAM' })]),
      ),
      400,
      'VALIDATION_FAILED',
    );
    // An organization manager who may not see the minor gets the generic D6 conflict.
    t.problem(
      await t.put(orgScheduler, body([cell(date, 'salah:isha', [], { management: 'PROGRAM' })])),
      409,
      'CONFLICT',
    );
  });

  it('the database refuses a protected holder in a program-managed slot (direct SQL)', async () => {
    const date = nextDate();
    const saved = await t.save(
      w.actors.owner,
      body([
        cell(date, 'salah:dhuhr', []),
        cell(date, 'salah:asr', [], { localStartTime: '15:30', localEndTime: '16:00', ...ORG }),
      ]),
    );
    const [programSlot, orgSlot] = saved.cells.map((c) => c.slotId as string);
    const assignment = await prisma.assignment.findUniqueOrThrow({
      where: { id: minorAssignment },
      select: { personId: true, programId: true, positionId: true },
    });
    const insertDuty = (slotId: string) =>
      prisma.$transaction(async (tx) => {
        const id = randomUUID();
        await tx.$executeRaw`
          INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
            slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at,
            updated_at)
          SELECT ${id}::uuid, ${minorAssignment}::uuid, ${assignment.personId}::uuid,
                 ${assignment.programId}::uuid, ${assignment.positionId}::uuid, s.id, 'ONE_OFF',
                 s.local_date, s.local_start_time, s.local_end_time, s.start_at, s.end_at, now()
          FROM responsibility_slots s WHERE s.id = ${slotId}::uuid`;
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
        return id;
      });
    await expect(insertDuty(programSlot as string)).rejects.toThrow(/slot_management/);
    await insertDuty(orgSlot as string);
    // Declassifying the slot by direct SQL (with a matching revision) is refused at commit.
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          UPDATE responsibility_slots SET management = 'PROGRAM', revision = revision + 1,
            version = version + 1 WHERE id = ${orgSlot}::uuid`;
        await tx.$executeRaw`
          INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
            congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
            start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
            change_reason)
          SELECT id, revision, program_id, series_key, congregation_key, local_date,
                 local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
                 work_location_id, holder_mode, management, status, 'EDITED'
          FROM responsibility_slots WHERE id = ${orgSlot}::uuid`;
      }),
    ).rejects.toThrow(/slot_management/);
    // A classification change without its revision snapshot is refused too (SREV).
    await expect(
      prisma.$executeRaw`UPDATE responsibility_slots SET management = 'PROGRAM'
                         WHERE id = ${programSlot}::uuid`.then(
        () =>
          prisma.$executeRaw`UPDATE responsibility_slots SET management = 'ORGANIZATION'
                           WHERE id = ${programSlot}::uuid`,
      ),
    ).rejects.toThrow(/schedule_revision/);
  });

  it('slot duties are not cancelled on their own; a started one only as the organization exception', async () => {
    const date = nextDate();
    const saved = await t.save(
      w.actors.owner,
      body([
        cell(date, 'salah:dhuhr', [w.assignments.iMasjid]),
        cell(date, 'salah:asr', [w.assignments.vMasjid], {
          localStartTime: '15:30',
          localEndTime: '16:00',
          ...ORG,
        }),
      ]),
    );
    const duties = saved.cells.map((c) => c.added[0]?.occurrenceId as string);
    const before = await fingerprint();
    for (const actor of [masjidScheduler, orgScheduler, w.actors.owner]) {
      for (const id of duties) {
        const duty = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
        for (const exception of [undefined, true]) {
          const res = await t.call(actor, 'post', `/schedules/occurrences/${id}/cancel`, {
            version: duty.version,
            reasonCategory: 'ILLNESS',
            reason: 'Synthetic illness',
            ...(exception ? { exception } : {}),
          });
          t.problem(res, 409, 'CONFLICT');
        }
        t.problem(
          await t.call(actor, 'patch', `/schedules/occurrences/${id}`, {
            version: duty.version,
            localEndTime: '13:50',
            reason: 'Synthetic',
          }),
          409,
          'CONFLICT',
        );
      }
    }
    expect(await fingerprint()).toBe(before);

    // A started slot duty (inserted directly: the timetable never creates one).
    const started = await prisma.$transaction(async (tx) => {
      const slotId = randomUUID();
      const dutyId = randomUUID();
      const yesterday = addDays(today, -1);
      await tx.$executeRaw`
        INSERT INTO responsibility_slots (id, program_id, series_key, local_date,
          local_start_time, local_end_time, start_at, end_at, management, updated_at)
        VALUES (${slotId}::uuid, ${w.programs.masjid}::uuid, 'salah:fajr', ${yesterday}::date,
          '05:30', '06:00', (${yesterday}::date + time '05:30') AT TIME ZONE 'America/Toronto',
          (${yesterday}::date + time '06:00') AT TIME ZONE 'America/Toronto', 'ORGANIZATION',
          now())`;
      await tx.$executeRaw`
        INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
          congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
          change_reason)
        SELECT id, revision, program_id, series_key, congregation_key, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               work_location_id, holder_mode, management, status, 'CREATED'
        FROM responsibility_slots WHERE id = ${slotId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at,
          updated_at)
        SELECT ${dutyId}::uuid, a.id, a.person_id, a.program_id, a.position_id, s.id, 'ONE_OFF',
               s.local_date, s.local_start_time, s.local_end_time, s.start_at, s.end_at, now()
        FROM responsibility_slots s, assignments a
        WHERE s.id = ${slotId}::uuid AND a.id = ${w.assignments.vMasjid}::uuid`;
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
        FROM shift_occurrences WHERE id = ${dutyId}::uuid`;
      return dutyId;
    });
    const cancel = (actor: Actor, exception?: boolean) =>
      t.call(actor, 'post', `/schedules/occurrences/${started}/cancel`, {
        version: 1,
        reasonCategory: 'ABSENCE',
        reason: 'Synthetic absence',
        ...(exception ? { exception } : {}),
      });
    t.problem(await cancel(orgScheduler), 409, 'OCCURRENCE_STARTED');
    t.problem(await cancel(masjidScheduler, true), 403, 'FORBIDDEN');
    t.problem(await cancel(schoolScheduler, true), 404, 'NOT_FOUND');
    const cancelled = t.ok(await cancel(orgScheduler, true), 200).body as { status: string };
    expect(cancelled.status).toBe('CANCELLED');
    const rev = await prisma.shiftOccurrenceRevision.findFirstOrThrow({
      where: { occurrenceId: started, revision: 2 },
    });
    expect(rev.changeReason).toBe('CANCELLED');
  });

  it('no other path reaches a protected slot holder: reads, history and the audit log', async () => {
    const date = nextDate();
    const saved = await t.save(
      w.actors.owner,
      body([cell(date, 'salah:dhuhr', [w.assignments.uMasjid], ORG)]),
    );
    const duty = saved.cells[0]?.added[0]?.occurrenceId as string;
    for (const actor of [masjidScheduler, orgScheduler, schoolScheduler]) {
      for (const path of [
        `/schedules/occurrences/${duty}`,
        `/schedules/occurrences/${duty}/revisions`,
      ]) {
        t.problem(await t.call(actor, 'get', path), 404, 'NOT_FOUND');
      }
      t.problem(
        await t.call(actor, 'post', `/schedules/occurrences/${duty}/cancel`, {
          version: 1,
          reasonCategory: 'ILLNESS',
          reason: 'Synthetic',
        }),
        404,
        'NOT_FOUND',
      );
    }
    // Lists never include it below the minors scope.
    const list = t.ok(
      await t.call(
        masjidScheduler,
        'get',
        `/schedules/occurrences?programId=${w.programs.masjid}&from=${date}&to=${date}`,
      ),
      200,
    ).body as { items: { id: string }[] };
    expect(list.items.map((o) => o.id)).not.toContain(duty);
    // The audit log (which names refused slots) is organization-scope `audit.read` only.
    for (const actor of [masjidScheduler, masjidSafeguarding, orgScheduler]) {
      t.problem(await t.call(actor, 'get', '/audit/events'), 403, 'FORBIDDEN');
    }
  });

  it('an age correction can no longer leave a protected holder in a program-managed slot (RM3-A)', async () => {
    const date = nextDate();
    const adult = await adultAssignment();
    await t.save(masjidScheduler, body([cell(date, 'salah:dhuhr', [adult.assignment])]));
    const correct = async (extra: Record<string, unknown>) => {
      const person = t.ok(await t.call(w.actors.owner, 'get', `/people/${adult.person}`), 200)
        .body as { version: number };
      return t.call(w.actors.owner, 'post', `/people/${adult.person}/age-classification`, {
        version: person.version,
        ageCategory: 'UNKNOWN',
        reason: 'Synthetic correction',
        ...extra,
      });
    };
    // Formerly the residual SM4: the correction is now refused and changes nothing ...
    t.problem(await correct({}), 409, 'SLOT_CLASSIFICATION_REQUIRED');
    expect(await slotOf(masjidScheduler, date, 'salah:dhuhr')).toMatchObject({
      holders: [expect.objectContaining({ assignmentId: adult.assignment })],
      management: 'PROGRAM',
    });
    // ... or classifies the slot in the same change; never an I9P state.
    t.ok(await correct({ slotResolution: 'CLASSIFY_ORGANIZATION' }), 200);
    expect(await slotOf(masjidScheduler, date, 'salah:dhuhr')).toMatchObject({
      holders: [],
      management: 'ORGANIZATION',
    });
    expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toHaveLength(0);
    // The program manager's change is the usual organization-managed refusal, not D6.
    t.problem(
      await t.put(masjidScheduler, body([cell(date, 'salah:dhuhr', [w.assignments.iMasjid])])),
      403,
      'FORBIDDEN',
    );
  });

  it('concurrent classification and program-manager saves serialize (never a program write after classification)', async () => {
    // Audit ids are UUIDv7 created inside each transaction after its locks: their order is the
    // order in which the two saves held the program's timetable lock.
    const slotAudit = (actor: Actor, slotId: string) =>
      prisma.auditEvent.findFirst({
        where: {
          actorUserId: actor.user.id,
          subjectId: slotId,
          action: { startsWith: 'schedule.slot.' },
        },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
    // Both serial orders, deterministically: the program save before the classification
    // succeeds; after it, it is refused.
    for (const programFirst of [true, false]) {
      const date = nextDate();
      await t.save(orgScheduler, body([cell(date, 'salah:dhuhr', [w.assignments.iMasjid])]));
      const pm = () =>
        t.put(masjidScheduler, body([cell(date, 'salah:dhuhr', [w.assignments.vMasjid])]));
      const classify = () =>
        t.save(orgScheduler, body([cell(date, 'salah:dhuhr', [w.assignments.iMasjid], ORG)]));
      if (programFirst) {
        t.ok(await pm(), 200);
        await classify();
      } else {
        await classify();
        t.problem(await pm(), 403, 'FORBIDDEN');
      }
    }
    const outcomes = new Set<number>();
    for (let round = 0; round < 10; round++) {
      const date = nextDate();
      const created = await t.save(
        orgScheduler,
        body([cell(date, 'salah:dhuhr', [w.assignments.iMasjid])]),
      );
      const slotId = created.cells[0]?.slotId as string;
      const [org, program] = await Promise.all([
        t.put(orgScheduler, body([cell(date, 'salah:dhuhr', [w.assignments.iMasjid], ORG)])),
        t.put(masjidScheduler, body([cell(date, 'salah:dhuhr', [w.assignments.vMasjid])])),
      ]);
      t.ok(org, 200);
      expect([200, 403]).toContain(program.status);
      outcomes.add(program.status);
      const slot = await slotOf(w.actors.owner, date, 'salah:dhuhr');
      expect(slot).toMatchObject({ management: 'ORGANIZATION' });
      expect(slot?.holders.map((h) => h.assignmentId)).toEqual([w.assignments.iMasjid]);
      const pm = await slotAudit(masjidScheduler, slotId);
      const classified = await prisma.auditEvent.findFirstOrThrow({
        where: {
          actorUserId: orgScheduler.user.id,
          subjectId: slotId,
          action: 'schedule.slot.changed',
        },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
      if (program.status === 200) {
        expect(pm && pm.id < classified.id).toBe(true);
      } else {
        expect(pm).toBeNull();
      }
    }
    // Every concurrent round ended in one of the two serial outcomes (asserted above).
    expect([...outcomes].every((o) => o === 200 || o === 403)).toBe(true);
  });

  it('a grant revoked during program-manager saves: no save succeeds after the revocation', async () => {
    const actor = await scopedActor(
      app,
      'Synthetic Revoked Scheduler',
      await customRole(
        app,
        'Revocable Scheduler',
        ['schedules.read', 'schedules.manage', 'workforce.read'],
        ['PROGRAM'],
      ),
      'PROGRAM',
      w.programs.masjid,
    );
    const grant = await prisma.userRoleGrant.findFirstOrThrow({ where: { userId: actor.user.id } });
    const dates = Array.from({ length: 12 }, () => nextDate());
    const saves = dates.map((d, i) =>
      new Promise((r) => setTimeout(r, i * 15)).then(() =>
        t.put(actor, body([cell(d, 'salah:dhuhr', [w.assignments.iMasjid])])),
      ),
    );
    const revoke = new Promise((r) => setTimeout(r, 60)).then(() =>
      t.call(w.actors.owner, 'post', `/access/grants/${grant.id}/revoke`, {
        reason: 'Synthetic revocation',
      }),
    );
    const [results, revoked] = await Promise.all([Promise.all(saves), revoke]);
    t.ok(revoked, 200);
    for (const res of results) expect([200, 401, 403]).toContain(res.status);
    // Audit ids are UUIDv7 created inside each transaction after the access-control lock: every
    // successful save precedes the revocation, none follows it.
    const revocation = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'access.grant.revoked', details: { path: ['grantId'], equals: grant.id } },
      select: { id: true },
    });
    const audits = await prisma.auditEvent.findMany({
      where: { actorUserId: actor.user.id, action: 'schedule.timetable.saved' },
      select: { id: true },
    });
    expect(audits).toHaveLength(results.filter((r) => r.status === 200).length);
    for (const a of audits) expect(a.id < revocation.id).toBe(true);
    t.problem(
      await t.put(actor, body([cell(nextDate(), 'salah:dhuhr', [w.assignments.iMasjid])])),
      403,
      'FORBIDDEN',
    );
  });
  it('a program manager’s answers never vary with protected holders, alone or mixed with other errors', async () => {
    const date = nextDate();
    await t.save(
      w.actors.owner,
      body([
        cell(date, 'salah:dhuhr', [w.assignments.uMasjid], ORG),
        cell(date, 'salah:asr', [], { localStartTime: '15:30', localEndTime: '16:00', ...ORG }),
      ]),
    );
    const unlinked = await t.location(w.actors.owner);
    const invalid = cell(nextDate(), 'salah:fajr', [], {
      localStartTime: '05:30',
      localEndTime: '06:00',
      workLocationId: unlinked,
    });
    const target = (seriesKey: string) =>
      seriesKey === 'salah:dhuhr'
        ? cell(date, 'salah:dhuhr', [w.assignments.iMasjid])
        : cell(date, 'salah:asr', [w.assignments.iMasjid], {
            localStartTime: '15:30',
            localEndTime: '16:00',
          });
    for (const [label, cells] of [
      ['alone', (k: string) => [target(k)]],
      ['before invalid', (k: string) => [target(k), invalid]],
      ['after invalid', (k: string) => [invalid, target(k)]],
    ] as const) {
      const a = await t.put(masjidScheduler, body(cells('salah:dhuhr')));
      const b = await t.put(masjidScheduler, body(cells('salah:asr')));
      expect({ label, status: a.status }).toEqual({ label, status: b.status });
      const normalize = (r: request.Response) =>
        JSON.stringify(strip(r)).replace(/salah:(dhuhr|asr)/g, 'KEY');
      expect(normalize(a)).toBe(normalize(b));
    }
  });

  it('residual on a started slot: a later age correction neither freezes it nor is reported', async () => {
    const a = await adultAssignment();
    const b = await adultAssignment();
    const yesterday = addDays(today, -1);
    // A started JOINT program slot with two adult holders (inserted directly).
    const slotId = randomUUID();
    const duties = [randomUUID(), randomUUID()];
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO responsibility_slots (id, program_id, series_key, local_date,
          local_start_time, local_end_time, start_at, end_at, holder_mode, updated_at)
        VALUES (${slotId}::uuid, ${w.programs.masjid}::uuid, 'salah:isha', ${yesterday}::date,
          '19:30', '20:00', (${yesterday}::date + time '19:30') AT TIME ZONE 'America/Toronto',
          (${yesterday}::date + time '20:00') AT TIME ZONE 'America/Toronto', 'JOINT', now())`;
      await tx.$executeRaw`
        INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
          congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
          change_reason)
        SELECT id, revision, program_id, series_key, congregation_key, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               work_location_id, holder_mode, management, status, 'CREATED'
        FROM responsibility_slots WHERE id = ${slotId}::uuid`;
      for (const [i, holder] of [a, b].entries()) {
        const id = duties[i] as string;
        await tx.$executeRaw`
          INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
            slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at,
            updated_at)
          SELECT ${id}::uuid, x.id, x.person_id, x.program_id, x.position_id, s.id, 'ONE_OFF',
                 s.local_date, s.local_start_time, s.local_end_time, s.start_at, s.end_at, now()
          FROM responsibility_slots s, assignments x
          WHERE s.id = ${slotId}::uuid AND x.id = ${holder.assignment}::uuid`;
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
    const person = t.ok(await t.call(w.actors.owner, 'get', `/people/${a.person}`), 200).body as {
      version: number;
    };
    t.ok(
      await t.call(w.actors.owner, 'post', `/people/${a.person}/age-classification`, {
        version: person.version,
        ageCategory: 'KNOWN_MINOR',
        reason: 'Synthetic correction',
      }),
      200,
    );
    expect((await t.violations()).filter((v) => v.invariant === 'I9P')).toEqual([]);
    // The co-holder's started duty can still be cancelled as the organization exception.
    t.ok(
      await t.call(orgScheduler, 'post', `/schedules/occurrences/${duties[1]}/cancel`, {
        version: 1,
        reasonCategory: 'ABSENCE',
        reason: 'Synthetic absence',
        exception: true,
      }),
      200,
    );
  });
});
