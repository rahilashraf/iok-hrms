import type { INestApplication } from '@nestjs/common';
import { occurrenceRevisionsResponseSchema, shiftOccurrenceSchema } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { assignmentVersion } from './support/schedules.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.1B: Salah responsibility slots and the timetable API (R13, S40; SA80 r3,
 * SA93–SA96) against the real API and PostgreSQL 17, synthetic data only.
 */
describe('Salah timetable and responsibility slots (PostgreSQL)', () => {
  let app: INestApplication;
  let t: ReturnType<typeof timetableClient>;
  let owner: Actor;
  let masjid: string;
  let school: string;
  let imam: string;
  const today = torontoToday();
  const d1 = addDays(today, 3);
  const d2 = addDays(today, 4);
  const d3 = addDays(today, 5);
  const range = (from = today, to = addDays(today, 60)) => ({ from, to });

  /** An adult with one open-ended assignment in `program` (default Masjid). */
  async function imamAssignment(programId = masjid) {
    const person = await t.imamPerson(owner);
    const e = await t.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
    const a = await t.assignment(owner, e.id, {
      positionId: imam,
      programId,
      startDate: '2026-01-01',
    });
    return { person, engagement: e.id, assignment: a.id };
  }

  const cell = (localDate: string, seriesKey: string, holders: string[], extra = {}) => ({
    localDate,
    seriesKey,
    localStartTime: seriesKey === 'salah:asr' ? '15:30' : '13:15',
    localEndTime: seriesKey === 'salah:asr' ? '16:00' : '13:45',
    holders: holders.map((assignmentId) => ({ assignmentId })),
    ...extra,
  });

  const liveDuties = (slotId: string) =>
    t.prisma.shiftOccurrence.findMany({
      where: { slotId, status: { not: 'CANCELLED' } },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    masjid = await t.program(owner, `Synthetic Masjid ${t.letters()}`);
    school = await t.program(owner, `Synthetic School ${t.letters()}`);
    imam = await t.position(owner, `Imam ${t.letters()}`);
  });

  afterAll(async () => {
    expect(await t.violations()).toEqual([]);
    await app.close();
  });

  it('creates slots and holder duties, and an identical resubmission writes nothing (SA80 r3)', async () => {
    const a = await imamAssignment();
    const cells = [d1, d2, d3].flatMap((d) => [
      cell(d, 'salah:dhuhr', [a.assignment]),
      cell(d, 'salah:asr', [a.assignment]),
    ]);
    const first = await t.save(owner, { programId: masjid, ...range(), cells });
    expect(first.summary).toMatchObject({ slotsCreated: 6, holdersAdded: 6, unchanged: 0 });
    expect(first.cells.every((c) => c.outcome === 'CREATED' && c.slotId)).toBe(true);
    const duty = await t.prisma.shiftOccurrence.findFirstOrThrow({
      where: { slotId: first.cells[0]?.slotId ?? '' },
    });
    expect(duty).toMatchObject({
      assignmentId: a.assignment,
      origin: 'ONE_OFF',
      status: 'DRAFT',
      revision: 1,
      label: 'salah:dhuhr',
    });
    const counts = async () => ({
      slotRevisions: await t.prisma.responsibilitySlotRevision.count({
        where: { slot: { programId: masjid } },
      }),
      dutyRevisions: await t.prisma.shiftOccurrenceRevision.count({
        where: { assignmentId: a.assignment },
      }),
      audits: await t.prisma.auditEvent.count({ where: { action: { startsWith: 'schedule.' } } }),
    });
    const before = await counts();
    const again = await t.save(owner, { programId: masjid, ...range(), cells });
    expect(again.summary).toMatchObject({ slotsCreated: 0, holdersAdded: 0, unchanged: 6 });
    expect(again.cells.map((c) => c.slotId)).toEqual(first.cells.map((c) => c.slotId));
    expect(await counts()).toEqual(before);
    // The grid shows the working copy for managers.
    const grid = await t.read(owner, `programId=${masjid}&from=${d1}&to=${d3}`);
    const mine = grid.slots.filter((s) => first.cells.some((c) => c.slotId === s.slotId));
    expect(mine).toHaveLength(6);
    expect(mine.every((s) => s.view === 'working' && s.pending && !s.unstaffed)).toBe(true);
    expect(mine[0]?.holders[0]).toMatchObject({ assignmentId: a.assignment, pending: true });
    const dhuhr = await t.read(
      owner,
      `programId=${masjid}&from=${d1}&to=${d3}&seriesKeys=salah:dhuhr`,
    );
    expect(dhuhr.slots.every((s) => s.seriesKey === 'salah:dhuhr')).toBe(true);
  });

  it('reassigns a holder by cancelling and succeeding, never duplicating the slot (R13.3)', async () => {
    const a = await imamAssignment();
    const b = await imamAssignment();
    const c = await imamAssignment();
    const date = addDays(today, 8);
    const created = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [a.assignment])],
    });
    const slotId = created.cells[0]?.slotId as string;
    const first = created.cells[0]?.added[0]?.occurrenceId as string;
    const moved = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [b.assignment])],
    });
    expect(moved.cells[0]).toMatchObject({ slotId, outcome: 'CHANGED', slotChanged: false });
    expect(moved.cells[0]?.reassigned).toEqual([
      {
        fromAssignmentId: a.assignment,
        fromOccurrenceId: first,
        toAssignmentId: b.assignment,
        toOccurrenceId: expect.any(String) as string,
      },
    ]);
    const live = await liveDuties(slotId);
    expect(live.map((o) => [o.assignmentId, o.succeedsOccurrenceId])).toEqual([
      [b.assignment, first],
    ]);
    const revisions = occurrenceRevisionsResponseSchema.parse(
      t.ok(await t.call(owner, 'get', `/schedules/occurrences/${first}/revisions`), 200).body,
    );
    expect(revisions.items.map((r) => [r.changeReason, r.status])).toEqual([
      ['CREATED', 'DRAFT'],
      ['REASSIGNED', 'CANCELLED'],
    ]);
    // A second change succeeds the successor; the chain stays within the slot.
    await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [c.assignment])],
    });
    const chain = await t.prisma.shiftOccurrence.findMany({
      where: { slotId },
      orderBy: { createdAt: 'asc' },
    });
    expect(chain.map((o) => o.status)).toEqual(['CANCELLED', 'CANCELLED', 'DRAFT']);
    expect(chain[2]?.succeedsOccurrenceId).toBe(chain[1]?.id);
    expect(chain[1]?.succeedsOccurrenceId).toBe(chain[0]?.id);
    expect(
      await t.prisma.responsibilitySlot.count({
        where: {
          programId: masjid,
          localDate: new Date(`${date}T00:00:00Z`),
          seriesKey: 'salah:dhuhr',
        },
      }),
    ).toBe(1);
    // The slot's own revision is unchanged by holder changes.
    expect(
      (await t.prisma.responsibilitySlot.findUniqueOrThrow({ where: { id: slotId } })).revision,
    ).toBe(1);
  });

  it('retimes the slot and its holders as revisions; removing holders leaves it unstaffed (SA95)', async () => {
    const a = await imamAssignment();
    const date = addDays(today, 9);
    const created = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:asr', [a.assignment])],
    });
    const slotId = created.cells[0]?.slotId as string;
    const retimed = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [
        cell(date, 'salah:asr', [a.assignment], { localStartTime: '15:45', localEndTime: '16:15' }),
      ],
    });
    expect(retimed.summary).toMatchObject({ slotsChanged: 1, holdersRetimed: 1 });
    const slot = await t.prisma.responsibilitySlot.findUniqueOrThrow({ where: { id: slotId } });
    expect(slot.revision).toBe(2);
    const [duty] = await liveDuties(slotId);
    expect(duty?.revision).toBe(2);
    expect(duty?.startAt.toISOString()).toBe(slot.startAt.toISOString());
    // End time omitted on an existing slot keeps it.
    const kept = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [
        {
          localDate: date,
          seriesKey: 'salah:asr',
          localStartTime: '15:45',
          holders: [{ assignmentId: a.assignment }],
        },
      ],
    });
    expect(kept.summary.unchanged).toBe(1);
    const emptied = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:asr', [], { localStartTime: '15:45', localEndTime: '16:15' })],
    });
    expect(emptied.cells[0]?.removed).toHaveLength(1);
    expect(await liveDuties(slotId)).toHaveLength(0);
    const grid = await t.read(owner, `programId=${masjid}&from=${date}&to=${date}`);
    expect(grid.slots.find((s) => s.slotId === slotId)).toMatchObject({
      unstaffed: true,
      holders: [],
    });
    // A removal is a cancellation with the timetable's category.
    const cancelled = await t.prisma.shiftOccurrenceRevision.findFirstOrThrow({
      where: { occurrenceId: duty?.id, status: 'CANCELLED' },
    });
    expect(cancelled).toMatchObject({
      changeReason: 'CANCELLED',
      cancellationCategory: 'SCHEDULE_CHANGE',
    });
  });

  it('cancels a slot with its duties, and a later cell creates a new slot (SA95)', async () => {
    const a = await imamAssignment();
    const date = addDays(today, 10);
    const created = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [a.assignment])],
    });
    const slotId = created.cells[0]?.slotId as string;
    const cancelled = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [{ localDate: date, seriesKey: 'salah:dhuhr', cancelled: true }],
    });
    expect(cancelled.cells[0]).toMatchObject({ outcome: 'CANCELLED', slotId });
    expect(
      (await t.prisma.responsibilitySlot.findUniqueOrThrow({ where: { id: slotId } })).status,
    ).toBe('CANCELLED');
    expect(await liveDuties(slotId)).toHaveLength(0);
    const absent = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [{ localDate: date, seriesKey: 'salah:dhuhr', cancelled: true }],
    });
    expect(absent.cells[0]?.outcome).toBe('ABSENT');
    const again = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [a.assignment])],
    });
    expect(again.cells[0]?.outcome).toBe('CREATED');
    expect(again.cells[0]?.slotId).not.toBe(slotId);
  });

  it('keeps SINGLE slots to one holder and JOINT holders within the slot (SA94)', async () => {
    const a = await imamAssignment();
    const b = await imamAssignment();
    const date = addDays(today, 11);
    t.problem(
      await t.put(owner, {
        programId: masjid,
        ...range(),
        cells: [cell(date, 'salah:isha', [a.assignment, b.assignment])],
      }),
      409,
      'SLOT_HOLDER_LIMIT',
    );
    const taraweeh = (holders: object[], start = '20:00', end = '22:00') => ({
      localDate: date,
      seriesKey: 'salah:taraweeh',
      localStartTime: start,
      localEndTime: end,
      holderMode: 'JOINT',
      holders,
    });
    const joint = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [
        taraweeh([
          { assignmentId: a.assignment, localStartTime: '20:00', localEndTime: '21:00' },
          { assignmentId: b.assignment, localStartTime: '21:00', localEndTime: '22:00' },
        ]),
      ],
    });
    const slotId = joint.cells[0]?.slotId as string;
    const duties = await liveDuties(slotId);
    expect(duties.map((o) => o.localStartTime.toISOString().slice(11, 16)).sort()).toEqual([
      '20:00',
      '21:00',
    ]);
    t.problem(
      await t.put(owner, {
        programId: masjid,
        ...range(),
        cells: [
          taraweeh([
            { assignmentId: a.assignment, localStartTime: '19:30', localEndTime: '21:00' },
          ]),
        ],
      }),
      422,
      'SUB_INTERVAL_OUTSIDE_SLOT',
    );
    // Switching back to SINGLE with two holders is refused; a sub-interval on SINGLE is 400.
    t.problem(
      await t.put(owner, {
        programId: masjid,
        ...range(),
        cells: [
          {
            ...taraweeh([{ assignmentId: a.assignment }, { assignmentId: b.assignment }]),
            holderMode: 'SINGLE',
          },
        ],
      }),
      409,
      'SLOT_HOLDER_LIMIT',
    );
    t.problem(
      await t.put(owner, {
        programId: masjid,
        ...range(),
        cells: [
          cell(date, 'salah:fajr', [], {
            localStartTime: '05:30',
            localEndTime: '06:00',
            holders: [
              { assignmentId: a.assignment, localStartTime: '05:30', localEndTime: '05:45' },
            ],
          }),
        ],
      }),
      400,
      'VALIDATION_FAILED',
    );
  });

  it('keeps two Jumuah congregations as two slots; the same Imam may lead both (SA93)', async () => {
    const a = await imamAssignment();
    const friday = addDays(today, 14);
    const jumuah = (congregationKey: string, start: string, end: string) => ({
      localDate: friday,
      seriesKey: 'salah:jumuah',
      congregationKey,
      localStartTime: start,
      localEndTime: end,
      holders: [{ assignmentId: a.assignment }],
    });
    const saved = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [jumuah('1', '13:15', '14:00'), jumuah('2', '14:30', '15:15')],
    });
    expect(new Set(saved.cells.map((c) => c.slotId)).size).toBe(2);
    expect(
      await t.prisma.shiftOccurrence.count({
        where: { assignmentId: a.assignment, status: { not: 'CANCELLED' } },
      }),
    ).toBe(2);
    // Overlapping congregations cannot share one Imam (I1).
    t.problem(
      await t.put(owner, {
        programId: masjid,
        ...range(),
        cells: [jumuah('3', '13:30', '14:15')],
      }),
      409,
      'CONFLICT',
    );
  });

  it('validates program, dates and the payload shape', async () => {
    const a = await imamAssignment();
    const other = await imamAssignment(school);
    const date = addDays(today, 12);
    const bad = async (body: Record<string, unknown>, status: number, code: string) =>
      t.problem(await t.put(owner, { programId: masjid, ...range(), ...body }), status, code);
    // An assignment of another program cannot hold a Masjid slot.
    await bad({ cells: [cell(date, 'salah:dhuhr', [other.assignment])] }, 400, 'VALIDATION_FAILED');
    // Outside from/to; twice the same key; duplicate holders; bad keys; too many cells; range.
    await bad(
      { cells: [cell(addDays(today, 70), 'salah:dhuhr', [a.assignment])] },
      400,
      'VALIDATION_FAILED',
    );
    await bad(
      { cells: [cell(date, 'salah:dhuhr', []), cell(date, 'salah:dhuhr', [])] },
      400,
      'VALIDATION_FAILED',
    );
    await bad(
      { cells: [cell(date, 'salah:dhuhr', [a.assignment, a.assignment], { holderMode: 'JOINT' })] },
      400,
      'VALIDATION_FAILED',
    );
    await bad({ cells: [cell(date, 'Salah:Dhuhr', [])] }, 400, 'VALIDATION_FAILED');
    await bad(
      { cells: [cell(date, 'salah:dhuhr', [], { congregationKey: 'Main Hall' })] },
      400,
      'VALIDATION_FAILED',
    );
    await bad(
      { cells: Array.from({ length: 1001 }, (_, i) => cell(date, `salah:s${i}`, [])) },
      400,
      'VALIDATION_FAILED',
    );
    await bad({ from: today, to: addDays(today, 93), cells: [] }, 400, 'VALIDATION_FAILED');
    // A new slot needs an end time; a Salah slot ends after it starts the same day.
    await bad(
      {
        cells: [
          { localDate: date, seriesKey: 'salah:maghrib', localStartTime: '17:00', holders: [] },
        ],
      },
      400,
      'VALIDATION_FAILED',
    );
    await bad(
      {
        cells: [
          cell(date, 'salah:maghrib', [], { localStartTime: '23:30', localEndTime: '00:10' }),
        ],
      },
      400,
      'VALIDATION_FAILED',
    );
    // A date outside the holder's assignment.
    const late = await t.imamPerson(owner);
    const e = await t.engagement(owner, late, {
      kind: 'EMPLOYMENT',
      startDate: addDays(today, 30),
    });
    const future = await t.assignment(owner, e.id, {
      positionId: imam,
      programId: masjid,
      startDate: addDays(today, 30),
    });
    await bad({ cells: [cell(date, 'salah:maghrib', [future.id])] }, 400, 'VALIDATION_FAILED');
    // Unknown program.
    t.problem(
      await t.put(owner, {
        programId: '00000000-0000-7000-8000-000000000000',
        ...range(),
        cells: [],
      }),
      404,
      'NOT_FOUND',
    );
  });

  it('never changes a slot that has started through the timetable', async () => {
    const a = await imamAssignment();
    t.problem(
      await t.put(owner, {
        programId: masjid,
        ...range(),
        cells: [
          cell(today, 'salah:fajr', [a.assignment], {
            localStartTime: '00:00',
            localEndTime: '00:20',
          }),
        ],
      }),
      409,
      'OCCURRENCE_STARTED',
    );
  });

  it('resolves DST gaps and folds for slots and holders (S5)', async () => {
    const a = await imamAssignment();
    const saved = await t.save(owner, {
      programId: masjid,
      from: '2027-03-14',
      to: '2027-03-14',
      cells: [
        cell('2027-03-14', 'salah:tahajjud', [a.assignment], {
          localStartTime: '02:30',
          localEndTime: '03:45',
        }),
      ],
    });
    const slot = await t.prisma.responsibilitySlot.findUniqueOrThrow({
      where: { id: saved.cells[0]?.slotId as string },
    });
    expect(slot.startAt.toISOString()).toBe('2027-03-14T07:30:00.000Z');
    expect(slot.dstFlags).toContain('DST_SHIFTED');
    const [duty] = await liveDuties(slot.id);
    expect(duty?.startAt.toISOString()).toBe('2027-03-14T07:30:00.000Z');
    const fold = await t.save(owner, {
      programId: masjid,
      from: '2027-11-07',
      to: '2027-11-07',
      cells: [
        cell('2027-11-07', 'salah:tahajjud', [a.assignment], {
          localStartTime: '01:30',
          localEndTime: '02:00',
        }),
      ],
    });
    const foldSlot = await t.prisma.responsibilitySlot.findUniqueOrThrow({
      where: { id: fold.cells[0]?.slotId as string },
    });
    expect(foldSlot.startAt.toISOString()).toBe('2027-11-07T05:30:00.000Z');
    expect(foldSlot.dstFlags).toContain('DST_AMBIGUOUS_RESOLVED');
  });

  it('keeps slot duties managed by the timetable: no direct edit or cancellation', async () => {
    const a = await imamAssignment();
    const date = addDays(today, 15);
    const saved = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [a.assignment])],
    });
    const id = saved.cells[0]?.added[0]?.occurrenceId as string;
    const duty = shiftOccurrenceSchema.parse(
      t.ok(await t.call(owner, 'get', `/schedules/occurrences/${id}`), 200).body,
    );
    expect(duty.slotId).toBe(saved.cells[0]?.slotId);
    t.problem(
      await t.call(owner, 'patch', `/schedules/occurrences/${id}`, {
        version: duty.version,
        localEndTime: '14:00',
        reason: 'Synthetic',
      }),
      409,
      'CONFLICT',
    );
    // Owner decision (PR #28 review): a slot holder is not cancelled on its own, even by the
    // Owner, with or without the exception flag (the duty has not started).
    for (const exception of [undefined, true]) {
      t.problem(
        await t.call(owner, 'post', `/schedules/occurrences/${id}/cancel`, {
          version: duty.version,
          reasonCategory: 'ILLNESS',
          reason: 'Synthetic illness',
          ...(exception ? { exception } : {}),
        }),
        409,
        'CONFLICT',
      );
    }
    // The timetable removes the holder (unstaffed) and later re-adds them as a new duty (not a
    // succession: nothing was reassigned).
    const removed = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [])],
    });
    expect(removed.cells[0]?.removed).toEqual([{ assignmentId: a.assignment, occurrenceId: id }]);
    const again = await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(date, 'salah:dhuhr', [a.assignment])],
    });
    expect(again.cells[0]?.added).toHaveLength(1);
    const [live] = await liveDuties(saved.cells[0]?.slotId as string);
    expect(live?.succeedsOccurrenceId).toBeNull();
  });

  it('counts slot duties in the Phase 2 schedule-impact guard', async () => {
    const a = await imamAssignment();
    await t.save(owner, {
      programId: masjid,
      ...range(),
      cells: [cell(addDays(today, 20), 'salah:dhuhr', [a.assignment])],
    });
    const refused = t.problem(
      await t.call(owner, 'post', `/assignments/${a.assignment}/end`, {
        version: await assignmentVersion(app, a.assignment),
        endDate: addDays(today, 10),
        endReasonCategory: 'COMPLETED',
        reason: 'Synthetic end',
      }),
      409,
      'SCHEDULE_IMPACT',
    );
    expect(refused.scheduleImpact).toMatchObject({ change: 'END', occurrences: 1 });
  });

  describe('database invariants under direct SQL (SA96)', () => {
    async function slotWithHolder(mode: 'SINGLE' | 'JOINT' = 'SINGLE') {
      const a = await imamAssignment();
      const b = await imamAssignment();
      const saved = await t.save(owner, {
        programId: masjid,
        ...range(),
        cells: [
          cell(
            addDays(today, 25 + Math.floor(Math.random() * 30)),
            `salah:x${t.letters()}`,
            [a.assignment],
            {
              holderMode: mode,
            },
          ),
        ],
      });
      return { a, b, slotId: saved.cells[0]?.slotId as string };
    }

    it('I8: a second live slot with the same key is refused', async () => {
      const { slotId } = await slotWithHolder();
      await expect(
        t.prisma.$executeRaw`INSERT INTO responsibility_slots (id, program_id, series_key,
            congregation_key, local_date, local_start_time, local_end_time, start_at, end_at,
            holder_mode, updated_at)
          SELECT gen_random_uuid(), program_id, series_key, congregation_key, local_date,
                 local_start_time, local_end_time, start_at, end_at, holder_mode, now()
          FROM responsibility_slots WHERE id = ${slotId}::uuid`,
      ).rejects.toThrow(/responsibility_slots_key/);
    });

    it('I9: a second live duty of one assignment in a slot is refused', async () => {
      const { a, slotId } = await slotWithHolder('JOINT');
      await expect(
        t.prisma.$executeRaw`INSERT INTO shift_occurrences (id, assignment_id, person_id,
            program_id, position_id, slot_id, origin, local_date, local_start_time,
            local_end_time, start_at, end_at, updated_at)
          SELECT gen_random_uuid(), assignment_id, person_id, program_id, position_id, slot_id,
                 origin, local_date, local_start_time, local_end_time, start_at, end_at, now()
          FROM shift_occurrences WHERE slot_id = ${slotId}::uuid AND assignment_id = ${a.assignment}::uuid`,
      ).rejects.toThrow(/shift_occurrences_slot_assignment_key/);
    });

    it('I9: a SINGLE slot refuses a second holder, and duties stay within the slot, at commit', async () => {
      const { b, slotId } = await slotWithHolder('SINGLE');
      const secondHolder = (startShift = '0 minutes') =>
        t.prisma.$transaction(async (tx) => {
          const id = (await tx.$queryRaw<{ id: string }[]>`SELECT gen_random_uuid()::text AS id`)[0]
            ?.id;
          await tx.$executeRaw`INSERT INTO shift_occurrences (id, assignment_id, person_id,
              program_id, position_id, slot_id, origin, local_date, local_start_time,
              local_end_time, start_at, end_at, updated_at)
            SELECT ${id}::uuid, a.id, a.person_id, a.program_id, a.position_id, s.id, 'ONE_OFF',
                   s.local_date, s.local_start_time, s.local_end_time,
                   s.start_at + ${startShift}::interval, s.end_at, now()
            FROM responsibility_slots s, assignments a
            WHERE s.id = ${slotId}::uuid AND a.id = ${b.assignment}::uuid`;
          await tx.$executeRaw`INSERT INTO shift_occurrence_revisions (occurrence_id, revision,
              assignment_id, person_id, program_id, position_id, work_location_id, template_id,
              slot_id, succeeds_occurrence_id, origin, local_date, local_start_time,
              local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached,
              status, self_prepared, change_reason)
            SELECT id, revision, assignment_id, person_id, program_id, position_id,
                   work_location_id, template_id, slot_id, succeeds_occurrence_id, origin,
                   local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
                   dst_flags, label, detached, status, self_prepared, 'CREATED'
            FROM shift_occurrences WHERE id = ${id}::uuid`;
        });
      await expect(secondHolder()).rejects.toThrow(/slot_holder_limit/);
      // Make the slot JOINT is not possible without its revision; instead check the interval
      // rule on a JOINT slot.
      const joint = await slotWithHolder('JOINT');
      await expect(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO shift_occurrences (id, assignment_id, person_id,
              program_id, position_id, slot_id, origin, local_date, local_start_time,
              local_end_time, start_at, end_at, updated_at)
            SELECT gen_random_uuid(), a.id, a.person_id, a.program_id, a.position_id, s.id, 'ONE_OFF',
                   s.local_date, s.local_start_time, s.local_end_time,
                   s.start_at - interval '30 minutes', s.end_at, now()
            FROM responsibility_slots s, assignments a
            WHERE s.id = ${joint.slotId}::uuid AND a.id = ${joint.b.assignment}::uuid`;
        }),
      ).rejects.toThrow(/slot_integrity|schedule_revision/);
    });

    it('slot identity is immutable and history append-only; successors need a cancelled predecessor', async () => {
      const { slotId } = await slotWithHolder();
      await expect(
        t.prisma
          .$executeRaw`UPDATE responsibility_slots SET series_key = 'salah:other' WHERE id = ${slotId}::uuid`,
      ).rejects.toThrow(/immutable/);
      await expect(
        t.prisma
          .$executeRaw`UPDATE responsibility_slot_revisions SET reason_note = 'x' WHERE slot_id = ${slotId}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        t.prisma.$executeRaw`DELETE FROM responsibility_slots WHERE id = ${slotId}::uuid`,
      ).rejects.toThrow(/never deleted/);
      await expect(
        t.prisma.$executeRawUnsafe('TRUNCATE responsibility_slots CASCADE'),
      ).rejects.toThrow(/never deleted|append-only/);
      const [live] = await liveDuties(slotId);
      await expect(
        t.prisma
          .$executeRaw`UPDATE shift_occurrences SET slot_id = NULL WHERE id = ${live?.id}::uuid`,
      ).rejects.toThrow(/immutable/);
    });
  });
});
