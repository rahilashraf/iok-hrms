import type { INestApplication } from '@nestjs/common';
import { CORRELATION_ID_HEADER } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { TIMETABLE_SCOPE_CONFLICT } from '../src/scheduling/timetable.service.js';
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
 * Batch 3.1B, owner decision D6 (review M3): a change to a slot that has a holder outside the
 * caller's manageable scope is refused with one generic `409 CONFLICT` that names no cell,
 * slot, holder, count or reason; nothing in the save is written; visible holders are never
 * changed while hidden ones are kept. Resubmitting the caller's own view is `UNCHANGED`.
 * Also owner decision D12: every duty a save changes is named in exactly one slot audit event.
 * Synthetic world of TEST-AND-ACCEPTANCE-PLAN §2 (U is a Person of unknown age: protected).
 */
describe('timetable: holders outside the caller’s scope (D6)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let w: ScopedWorld;
  const today = torontoToday();
  let masjidScheduler: Actor;
  let schoolScheduler: Actor;
  let orgScheduler: Actor;
  /** Extra protected (unknown-age) holders in the Masjid. */
  const protectedHolders: string[] = [];
  /** Every 409 body collected, for the consistency check. */
  const conflicts: { label: string; body: Record<string, unknown>; text: string }[] = [];
  let day = 20;

  const nextDate = () => addDays(today, day++);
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
  /** The working state of the Masjid program (slots, duties, revisions, slot audit events). */
  const fingerprint = async () => {
    const rows = await prisma.$queryRaw<{ fp: string }[]>`
      SELECT md5(coalesce((SELECT string_agg(concat_ws('|', s.id, s.status, s.revision,
                 s.version, s.start_at, s.end_at, s.holder_mode), ',' ORDER BY s.id)
               FROM responsibility_slots s WHERE s.program_id = ${w.programs.masjid}::uuid), '')
        || coalesce((SELECT string_agg(concat_ws('|', o.id, o.status, o.revision, o.start_at,
                 o.end_at), ',' ORDER BY o.id)
               FROM shift_occurrences o WHERE o.program_id = ${w.programs.masjid}::uuid), '')
        || (SELECT count(*) FROM responsibility_slot_revisions r
              JOIN responsibility_slots s ON s.id = r.slot_id
             WHERE s.program_id = ${w.programs.masjid}::uuid)::text
        || (SELECT count(*) FROM shift_occurrence_revisions r
              JOIN shift_occurrences o ON o.id = r.occurrence_id
             WHERE o.program_id = ${w.programs.masjid}::uuid)::text) AS fp`;
    const audits = await prisma.auditEvent.count({
      where: { action: { startsWith: 'schedule.' } },
    });
    return { fp: rows[0]?.fp, audits };
  };
  /** Expect the generic conflict, nothing written, and keep the body for comparison. */
  const conflict = async (label: string, actor: Actor, cells: object[]) => {
    const before = await fingerprint();
    const res = await t.put(actor, body(cells));
    const problem = t.problem(res, 409, 'CONFLICT');
    expect(problem.detail).toBe(TIMETABLE_SCOPE_CONFLICT);
    expect(await fingerprint()).toEqual(before);
    conflicts.push({
      label,
      body: JSON.parse(res.text) as Record<string, unknown>,
      text: res.text,
    });
    return problem;
  };
  const protectedAssignment = async (age: 'UNKNOWN' | 'KNOWN_MINOR') => {
    const person = await t.imamPerson(w.actors.owner, age);
    const e = await t.engagement(w.actors.safeguarding, person, {
      kind: 'VOLUNTEER',
      startDate: addDays(today, -30),
    });
    return (
      await t.assignment(w.actors.safeguarding, e.id, {
        positionId: w.positions.helper,
        programId: w.programs.masjid,
        startDate: addDays(today, -30),
      })
    ).id;
  };
  const slotOf = async (actor: Actor, date: string, seriesKey: string) =>
    (
      await t.read(
        actor,
        `programId=${w.programs.masjid}&from=${date}&to=${date}&seriesKeys=${seriesKey}`,
      )
    ).slots[0];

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
    orgScheduler = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      'Synthetic Org Scheduler',
    );
    protectedHolders.push(
      await protectedAssignment('UNKNOWN'),
      await protectedAssignment('KNOWN_MINOR'),
    );
  });

  afterAll(async () => {
    expect(await t.violations()).toEqual([]);
    await app.close();
  });

  it('SINGLE slot with a protected holder: the caller’s view is unchanged; any change is a generic 409', async () => {
    const date = nextDate();
    const isha = (holders: string[], extra = {}) =>
      cell(date, 'salah:isha', holders, {
        localStartTime: '19:30',
        localEndTime: '20:00',
        ...extra,
      });
    const saved = await t.save(w.actors.owner, body([isha([w.assignments.uMasjid])]));
    const slotId = saved.cells[0]?.slotId as string;
    const duty = saved.cells[0]?.added[0]?.occurrenceId as string;
    // The program manager sees an unstaffed slot; resubmitting that view writes nothing.
    expect(await slotOf(masjidScheduler, date, 'salah:isha')).toMatchObject({
      slotId,
      holders: [],
      hiddenHolders: null,
      unstaffed: true,
    });
    const before = await fingerprint();
    const same = await t.save(masjidScheduler, body([isha([])]));
    expect(same.cells[0]).toMatchObject({ slotId, outcome: 'UNCHANGED', removed: [], added: [] });
    expect(await fingerprint()).toEqual(before);
    // Every change is refused identically: add, retime, mode change, cancel.
    await conflict('single:add', masjidScheduler, [isha([w.assignments.iMasjid])]);
    await conflict('single:retime', masjidScheduler, [isha([], { localEndTime: '20:05' })]);
    await conflict('single:mode', masjidScheduler, [isha([], { holderMode: 'JOINT' })]);
    await conflict('single:cancel', masjidScheduler, [isha([], { cancelled: true })]);
    // The organization manager without read_minors: same view rule, same refusal.
    const org = await t.save(orgScheduler, body([isha([])]));
    expect(org.cells[0]?.outcome).toBe('UNCHANGED');
    await conflict('single:org-add', orgScheduler, [isha([w.assignments.iMasjid])]);
    // Naming the protected holder is "not found", exactly as for an unknown id.
    const unknown = t.problem(
      await t.put(masjidScheduler, body([isha([w.assignments.uMasjid])])),
      404,
      'NOT_FOUND',
    );
    const missing = t.problem(
      await t.put(masjidScheduler, body([isha(['01900000-0000-7000-8000-000000000000'])])),
      404,
      'NOT_FOUND',
    );
    expect(unknown.detail).toBe(missing.detail);
    // The protected duty is intact; a caller with authority still manages the slot.
    expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: duty } })).toMatchObject({
      status: 'DRAFT',
      revision: 1,
    });
    const owner = await t.save(w.actors.owner, body([isha([w.assignments.iMasjid])]));
    expect(owner.cells[0]?.reassigned).toHaveLength(1);
  });

  it('JOINT slot: visible holders are never changed while hidden ones are kept', async () => {
    const date = nextDate();
    const joint = (holders: string[], extra = {}) =>
      cell(date, 'salah:maghrib', holders, {
        localStartTime: '17:00',
        localEndTime: '17:20',
        holderMode: 'JOINT',
        ...extra,
      });
    const saved = await t.save(
      w.actors.owner,
      body([joint([w.assignments.iMasjid, w.assignments.uMasjid, ...protectedHolders])]),
    );
    expect(saved.summary.holdersAdded).toBe(4);
    const slot = await slotOf(masjidScheduler, date, 'salah:maghrib');
    expect(slot?.holders.map((h) => h.assignmentId)).toEqual([w.assignments.iMasjid]);
    expect(slot).toMatchObject({ hiddenHolders: null, unstaffed: false });
    expect(
      (await t.save(masjidScheduler, body([joint([w.assignments.iMasjid])]))).summary,
    ).toMatchObject({ unchanged: 1 });
    await conflict('joint:remove-visible', masjidScheduler, [joint([])]);
    await conflict('joint:add', masjidScheduler, [
      joint([w.assignments.iMasjid, w.assignments.vMasjid]),
    ]);
    await conflict('joint:reassign', masjidScheduler, [joint([w.assignments.vMasjid])]);
    await conflict('joint:sub-interval', masjidScheduler, [
      cell(date, 'salah:maghrib', [], {
        localStartTime: '17:00',
        localEndTime: '17:20',
        holderMode: 'JOINT',
        holders: [
          { assignmentId: w.assignments.iMasjid, localStartTime: '17:00', localEndTime: '17:10' },
        ],
      }),
    ]);
    await conflict('joint:to-single', masjidScheduler, [
      joint([w.assignments.iMasjid], { holderMode: 'SINGLE' }),
    ]);
  });

  it('a minor and an unknown-age holder are indistinguishable (no protection category)', async () => {
    // protectedHolders[0] is of unknown age, [1] a known minor.
    for (const [n, holder] of protectedHolders.entries()) {
      const date = nextDate();
      await t.save(w.actors.owner, body([cell(date, 'salah:dhuhr', [holder])]));
      expect(await slotOf(masjidScheduler, date, 'salah:dhuhr')).toMatchObject({
        holders: [],
        unstaffed: true,
      });
      await conflict(`category:${n}`, masjidScheduler, [
        cell(date, 'salah:dhuhr', [w.assignments.iMasjid]),
      ]);
    }
  });

  it('no free probe: every other error takes precedence over the conflict (review R-M3)', async () => {
    const date = nextDate();
    // H holds a protected Person; N a holder the manager can see. Both look the same otherwise.
    await t.save(
      w.actors.owner,
      body([
        cell(date, 'salah:dhuhr', [w.assignments.uMasjid]),
        cell(date, 'salah:asr', [], { localStartTime: '15:30', localEndTime: '16:00' }),
      ]),
    );
    const unlinked = await t.location(w.actors.owner);
    const probes: [
      string,
      number,
      string,
      (seriesKey: string, times: Record<string, unknown>) => object[],
    ][] = [
      // An invalid location on an otherwise unchanged cell.
      [
        'location',
        400,
        'VALIDATION_FAILED',
        (k, times) => [cell(date, k, [], { ...times, workLocationId: unlinked })],
      ],
      // A cancellation plus an unknown holder in another cell.
      [
        'unknown holder',
        404,
        'NOT_FOUND',
        (k, times) => [
          cell(date, k, [], { ...times, cancelled: true }),
          cell(nextDate(), 'salah:fajr', ['01900000-0000-7000-8000-000000000000'], {
            localStartTime: '05:30',
            localEndTime: '06:00',
          }),
        ],
      ],
      // Two holders in a SINGLE slot.
      [
        'holder limit',
        409,
        'SLOT_HOLDER_LIMIT',
        (k, times) => [cell(date, k, [w.assignments.iMasjid, w.assignments.vMasjid], times)],
      ],
    ];
    for (const [label, status, code, cells] of probes) {
      const before = await fingerprint();
      const hidden = t.problem(
        await t.put(masjidScheduler, body(cells('salah:dhuhr', {}))),
        status,
        code,
      );
      const plain = t.problem(
        await t.put(
          masjidScheduler,
          body(cells('salah:asr', { localStartTime: '15:30', localEndTime: '16:00' })),
        ),
        status,
        code,
      );
      // Details echo only the request (e.g. the series key), never anything about the holders.
      const strip = ({ correlationId: _c, instance: _i, detail, ...rest }: typeof hidden) => ({
        ...rest,
        detail: detail?.replace(/salah:(dhuhr|asr)/g, 'KEY'),
      });
      expect({ label, ...strip(hidden) }).toEqual({ label, ...strip(plain) });
      expect(await fingerprint()).toEqual(before);
    }
  });

  it('mixed-authority bulk save: one refused cell rolls back every cell, wherever it is', async () => {
    const date = nextDate();
    const other = nextDate();
    await t.save(w.actors.owner, body([cell(date, 'salah:dhuhr', [w.assignments.uMasjid])]));
    const own = await t.save(
      masjidScheduler,
      body([
        cell(date, 'salah:asr', [w.assignments.iMasjid], {
          localStartTime: '15:30',
          localEndTime: '16:00',
        }),
      ]),
    );
    expect(own.summary.slotsCreated).toBe(1);
    const allowed = [
      cell(other, 'salah:dhuhr', [w.assignments.iMasjid]),
      cell(other, 'salah:asr', [w.assignments.vMasjid], {
        localStartTime: '15:30',
        localEndTime: '16:00',
      }),
      cell(date, 'salah:asr', [w.assignments.vMasjid], {
        localStartTime: '15:30',
        localEndTime: '16:00',
      }),
    ];
    const refused = cell(date, 'salah:dhuhr', [w.assignments.tMasjid]);
    await conflict('bulk:first', masjidScheduler, [refused, ...allowed]);
    await conflict('bulk:middle', masjidScheduler, [
      ...allowed.slice(0, 1),
      refused,
      ...allowed.slice(1),
    ]);
    await conflict('bulk:last', masjidScheduler, [...allowed, refused]);
    // Without the refused cell the same save succeeds (the rollback was the refusal's only cause).
    const ok = await t.save(masjidScheduler, body(allowed));
    expect(ok.summary).toMatchObject({ slotsCreated: 2, holdersReassigned: 1 });
  });

  it('program isolation: another program’s manager gets the program refusal, never the conflict', async () => {
    const date = nextDate();
    await t.save(w.actors.owner, body([cell(date, 'salah:dhuhr', [w.assignments.uMasjid])]));
    for (const cells of [
      [cell(date, 'salah:dhuhr', [])],
      [cell(date, 'salah:dhuhr', [w.assignments.tSchool])],
    ]) {
      const res = await t.put(schoolScheduler, body(cells));
      t.problem(res, 403, 'FORBIDDEN');
      expect(res.text).not.toContain(TIMETABLE_SCOPE_CONFLICT);
    }
    t.problem(
      await t.call(
        schoolScheduler,
        'get',
        `/schedules/series/timetable?programId=${w.programs.masjid}&from=${date}&to=${date}`,
      ),
      403,
      'FORBIDDEN',
    );
  });

  it('every refusal is the same response, and discloses no identity, count or protection', async () => {
    expect(conflicts.length).toBeGreaterThanOrEqual(15);
    const normalize = ({ correlationId, instance, ...rest }: Record<string, unknown>) => {
      expect(typeof correlationId).toBe('string');
      return { rest, keys: Object.keys({ correlationId, instance, ...rest }).sort() };
    };
    const reference = normalize(conflicts[0]?.body ?? {});
    expect(reference.rest).toEqual({
      type: expect.any(String) as unknown,
      title: expect.any(String) as unknown,
      status: 409,
      code: 'CONFLICT',
      detail: TIMETABLE_SCOPE_CONFLICT,
    });
    const secrets = [
      w.assignments.uMasjid,
      w.people.U,
      ...protectedHolders,
      w.assignments.iMasjid,
      w.assignments.tMasjid,
    ];
    const slotIds = (
      await prisma.responsibilitySlot.findMany({
        where: { programId: w.programs.masjid },
        select: { id: true },
      })
    ).map((s) => s.id);
    for (const c of conflicts) {
      expect({ label: c.label, ...normalize(c.body) }).toEqual({ label: c.label, ...reference });
      for (const secret of [...secrets, ...slotIds]) expect(c.text).not.toContain(secret);
      expect(c.text).not.toMatch(
        /\b(protected|minors?|age|hidden|holders?)\b|cells\.\d|\d+ (slots?|holders?)/i,
      );
    }
    // Each refusal is audited for authorized auditors (slot named there, not in the response).
    const denied = await prisma.auditEvent.findMany({
      where: {
        action: 'access.denied',
        details: { path: ['where'], equals: 'timetable:holder_outside_scope' },
      },
      select: { subjectType: true, subjectId: true, outcome: true },
    });
    expect(denied.length).toBeGreaterThanOrEqual(conflicts.length);
    expect(
      denied.every((d) => d.subjectType === 'responsibility_slot' && d.outcome === 'DENIED'),
    ).toBe(true);
  });

  it('D12: every duty revision written by a save is named in exactly one slot audit event', async () => {
    const date = nextDate();
    const cells = (dhuhr: string[], asr: string[], maghribEnd: string, ishaHolders: string[]) => [
      cell(date, 'salah:dhuhr', dhuhr),
      cell(date, 'salah:asr', asr, {
        localStartTime: '15:30',
        localEndTime: '16:00',
        holderMode: 'JOINT',
      }),
      cell(date, 'salah:maghrib', [w.assignments.iMasjid], {
        localStartTime: '17:00',
        localEndTime: maghribEnd,
      }),
      cell(date, 'salah:isha', ishaHolders, { localStartTime: '19:30', localEndTime: '20:00' }),
    ];
    await t.save(
      w.actors.owner,
      body(
        cells([w.assignments.iMasjid], [w.assignments.tMasjid, w.assignments.vMasjid], '17:20', [
          w.assignments.vMasjid,
        ]),
      ),
    );
    // Reassign Dhuhr, remove one JOINT holder, retime Maghrib, cancel Isha's holder.
    const res: request.Response = await t.put(
      w.actors.owner,
      body(cells([w.assignments.tMasjid], [w.assignments.tMasjid], '17:25', [])),
    );
    t.ok(res, 200);
    const correlationId = res.headers[CORRELATION_ID_HEADER] as string;
    expect(correlationId).toBeTruthy();
    const revised = await prisma.shiftOccurrenceRevision.findMany({
      where: { correlationId },
      select: { occurrenceId: true, assignmentId: true },
    });
    const events = await prisma.auditEvent.findMany({
      where: { correlationId, action: { startsWith: 'schedule.slot.' } },
      select: { subjectId: true, details: true },
    });
    type Ref = { occurrenceId: string; assignmentId: string };
    type Move = {
      fromOccurrenceId: string;
      toOccurrenceId: string;
      fromAssignmentId: string;
      toAssignmentId: string;
    };
    // Each (duty, assignment) pair named by the audit events matches the revision rows.
    const named = events.flatMap((e) => {
      const d = e.details as { added: Ref[]; removed: Ref[]; reassigned: Move[]; retimed: Ref[] };
      return [
        ...[...d.added, ...d.removed, ...d.retimed].map(
          (r) => `${r.occurrenceId}/${r.assignmentId}`,
        ),
        ...d.reassigned.flatMap((r) => [
          `${r.fromOccurrenceId}/${r.fromAssignmentId}`,
          `${r.toOccurrenceId}/${r.toAssignmentId}`,
        ]),
      ];
    });
    expect(new Set(named).size).toBe(named.length);
    expect([...named].sort()).toEqual(
      revised.map((r) => `${r.occurrenceId}/${r.assignmentId}`).sort(),
    );
    expect(revised).toHaveLength(5); // 2 reassignment + 1 removal + 1 retime + 1 removal
    const slotRevisions = await prisma.responsibilitySlotRevision.findMany({
      where: { correlationId },
      select: { slotId: true },
    });
    const subjects = new Set(events.map((e) => e.subjectId));
    for (const r of slotRevisions) expect(subjects.has(r.slotId)).toBe(true);
  });
});
