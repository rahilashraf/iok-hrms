import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type CoverageAssignment,
  coverageAssignmentSchema,
  coverageBoardResponseSchema,
  coverageCandidatesResponseSchema,
  type CoverageRequirement,
  coverageRequirementSchema,
  publicationPreviewSchema,
  publicationSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { publishedProjection } from '../src/scheduling/coverage-projection.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { assignmentVersion, movePreviewToken, scheduleClient } from './support/schedules.js';
import { connectForRaces } from './support/schedule-sql.js';
import { customRole } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.4B: supply coverage (R12, S12–S15, S20, S22, S28, S42; Q2–Q4) against the
 * real API and PostgreSQL 17, synthetic data only.
 *
 * The suite runs in its **own scratch database**: its last part activates eligibility
 * enforcement, which is global and one-way (R11.4). Every test builds its own program and
 * people, and the invariant view must be empty after each one.
 */
describe('supply coverage (PostgreSQL, scratch database)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let admin: Actor;
  let teacher: string;
  let helper: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  let day = 20;
  const nextDay = () => d((day += 1));
  const ACK = 'Synthetic: the coordinator reviewed the substitute';

  /** A program with a holder H (EMPLOYMENT) and a supply substitute S (TEMPORARY_PAID). */
  async function world(opts: { holderKind?: string; subKind?: string; subPosition?: string } = {}) {
    const program = await s.program(owner, `Synthetic Cover ${s.letters()}`);
    const holder = await s.person(owner);
    const sub = await s.person(owner);
    const he = await s.engagement(owner, holder, {
      kind: opts.holderKind ?? 'EMPLOYMENT',
      startDate: d(-30),
    });
    const se = await s.engagement(owner, sub, {
      kind: opts.subKind ?? 'TEMPORARY_PAID',
      startDate: d(-30),
    });
    const holderAssignment = (
      await s.assignment(owner, he.id, {
        positionId: teacher,
        programId: program,
        startDate: d(-30),
      })
    ).id;
    const subAssignment = (
      await s.assignment(owner, se.id, {
        positionId: opts.subPosition ?? teacher,
        programId: program,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    return { program, holder, sub, holderAssignment, subAssignment, subEngagement: se.id };
  }

  const duty = (assignmentId: string, date: string, from = '08:30', to = '15:30') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const publish = (
    actor: Actor,
    programId: string,
    date: string,
    extra: Record<string, unknown> = {},
  ) =>
    withPreviewToken(
      s,
      actor,
      ackUndeliverable({ programId, from: date, to: date, ...extra }),
    ).then((body) => s.call(actor, 'post', '/schedules/publications', body, randomUUID()));

  const published = async (actor: Actor, programId: string, date: string, extra = {}) =>
    publicationSchema.parse(s.ok(await publish(actor, programId, date, extra), 201).body);

  const request = async (
    actor: Actor,
    occurrenceId: string,
    body: Record<string, unknown> = {},
    status = 201,
  ): Promise<CoverageRequirement> =>
    coverageRequirementSchema.parse(
      s.ok(
        await s.call(
          actor,
          'post',
          `/schedules/occurrences/${occurrenceId}/coverage-requirements`,
          {
            reasonCategory: 'TRAINING',
            ...body,
          },
        ),
        status,
      ).body,
    );

  const cover = async (
    actor: Actor,
    requirementId: string,
    body: Record<string, unknown>,
    status = 201,
  ): Promise<CoverageAssignment> =>
    coverageAssignmentSchema.parse(
      s.ok(
        await s.call(
          actor,
          'post',
          `/schedules/coverage-requirements/${requirementId}/assignments`,
          {
            payArrangement: 'SEPARATELY_PAID',
            ...body,
          },
        ),
        status,
      ).body,
    );

  const coverCall = (actor: Actor, requirementId: string, body: Record<string, unknown>) =>
    s.call(actor, 'post', `/schedules/coverage-requirements/${requirementId}/assignments`, {
      payArrangement: 'SEPARATELY_PAID',
      ...body,
    });

  const releaseRequest = async (actor: Actor, q: { id: string; version: number }) =>
    coverageRequirementSchema.parse(
      s.ok(
        await s.call(actor, 'post', `/schedules/coverage-requirements/${q.id}/release`, {
          version: q.version,
          reasonCategory: 'ILLNESS',
        }),
        200,
      ).body,
    );

  const requirementRow = (id: string) =>
    prisma.coverageRequirement.findUniqueOrThrow({ where: { id } });
  const coverageRow = (id: string) =>
    prisma.coverageAssignment.findUniqueOrThrow({ where: { id } });

  const projection = async (occurrenceId: string) => {
    const [p] = await publishedProjection(prisma, [occurrenceId]);
    if (!p) throw new Error('no projection');
    const t = (ms: number) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(ms);
    const fmt = (i: { start: number; end: number }) => `${t(i.start)}-${t(i.end)}`;
    return {
      holder: p.holder.map(fmt),
      substitutes: p.substitutes.map((x) => `${x.personId}:${fmt(x.interval)}`),
      uncovered: p.uncovered.map(fmt),
    };
  };

  const endAssignment = (actor: Actor, id: string, body: Record<string, unknown>, key?: string) =>
    s.call(
      actor,
      'post',
      `/assignments/${id}/end`,
      { endReasonCategory: 'COMPLETED', reason: 'Synthetic end', ...body },
      key,
    );

  /** A published 08:30–15:30 duty of the holder. */
  async function publishedDuty(w: Awaited<ReturnType<typeof world>>, date = nextDay()) {
    const o = await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    return { o, date };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('coverage');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    teacher = await s.position(owner, `Teacher ${s.letters()}`);
    helper = await s.position(owner, `Helper ${s.letters()}`);
  }, 180_000);

  afterEach(async () => {
    if (prisma) expect(await s.violations()).toEqual([]);
  });

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // -------------------------------------------------------------------------
  // SA35, SA36 (r3), SA37, SA91, SA92: the R12 lifecycle and the projections
  // -------------------------------------------------------------------------

  it('SA35 full coverage: the original duty stays published; holder released, substitute expected; history kept', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    const before = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } });
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    expect(q).toMatchObject({ releaseState: 'RELEASED', pending: true, published: null });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    expect(c).toMatchObject({ status: 'DRAFT', pending: true, payArrangement: 'SEPARATELY_PAID' });
    // Nothing is effective before publication (R12.2).
    expect(await projection(o.id)).toEqual({
      holder: ['08:30-15:30'],
      substitutes: [],
      uncovered: [],
    });
    const pub = await published(admin, w.program, date);
    expect(pub.items.map((i) => i.subjectType).sort()).toEqual([
      'COVERAGE',
      'COVERAGE_REQUIREMENT',
    ]);
    expect(await projection(o.id)).toEqual({
      holder: [],
      substitutes: [`${w.sub}:08:30-15:30`],
      uncovered: [],
    });
    // The original duty is untouched and still published.
    const duty0 = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } });
    expect(duty0).toMatchObject({
      status: 'PUBLISHED',
      publishedLive: true,
      revision: before.revision,
      publishedRevision: before.publishedRevision,
      version: before.version,
    });
    const cov = await coverageRow(c.id);
    expect(cov).toMatchObject({ status: 'CONFIRMED', publishedStatus: 'CONFIRMED' });
    expect(cov.eligibilitySnapshot).toMatchObject({
      enforcement: 'NOT_ACTIVE',
      substituteAssignmentId: w.subAssignment,
      positionDifferent: false,
    });
    // History: every revision of both, and the publication items.
    expect(
      (await prisma.coverageAssignmentRevision.findMany({ where: { coverageId: c.id } })).map(
        (r) => r.changeReason,
      ),
    ).toEqual(['CREATED', 'PUBLISHED']);
    expect(
      (await prisma.coverageRequirementRevision.findMany({ where: { requirementId: q.id } })).map(
        (r) => r.releaseState,
      ),
    ).toEqual(['RELEASED']);
    // The published side of R12.2, enforced by the database on its own (the invariant behind
    // the publication gate's COVERAGE_REQUIREMENT_NOT_RELEASED, mutation C16): a request whose
    // published state leaves RELEASED while its coverage is published CONFIRMED is refused. Only
    // that constraint trigger is made immediate, so no other commit check can answer first.
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          'SET CONSTRAINTS "coverage_requirements_coverage_check" IMMEDIATE',
        );
        await tx.$executeRaw`UPDATE coverage_requirements
          SET published_release_state = 'WITHDRAWN', version = version + 1
          WHERE id = ${q.id}::uuid`;
      }),
    ).rejects.toThrow(/coverage_not_released/);
    expect(await coverageRow(c.id)).toMatchObject({ publishedStatus: 'CONFIRMED' });
  });

  it('SA36 (r3) Scenario C: exploring changes nothing; released 08:30–11:00 with S 08:30–10:00 leaves 10:00–11:00 uncovered', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { localStartTime: '08:30', localEndTime: '11:00' });
    expect(q).toMatchObject({ releaseState: 'EXPLORING', pending: false, fill: null });
    // EXPLORING is never pending, never published and never affects expected work.
    const pre = publicationPreviewSchema.parse(
      s.ok(
        await s.call(
          admin,
          'get',
          `/schedules/publications/preview?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    expect([...pre.added, ...pre.changed, ...pre.cancelled]).toEqual([]);
    expect(await projection(o.id)).toEqual({
      holder: ['08:30-15:30'],
      substitutes: [],
      uncovered: [],
    });
    const released = await releaseRequest(admin, q);
    await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    expect(released.releaseState).toBe('RELEASED');
    await published(admin, w.program, date);
    expect(await projection(o.id)).toEqual({
      holder: ['11:00-15:30'],
      substitutes: [`${w.sub}:08:30-10:00`],
      uncovered: ['10:00-11:00'],
    });
    const board = coverageBoardResponseSchema.parse(
      s.ok(
        await s.call(
          admin,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    expect(board.items).toHaveLength(1);
    expect(board.items[0]).toMatchObject({
      fill: 'PARTIALLY_COVERED',
      published: { releaseState: 'RELEASED', fill: 'PARTIALLY_COVERED' },
    });
    expect(
      board.items[0]?.published?.uncovered.map((u) => `${u.localStartTime}-${u.localEndTime}`),
    ).toEqual(['10:00-11:00']);
  });

  it('SA37 two substitutes split one request; an overlapping third is refused (I4)', async () => {
    const w = await world();
    const extra = await world();
    const second = (
      await s.assignment(
        owner,
        (await s.engagement(owner, extra.sub, { kind: 'EMPLOYMENT', startDate: d(-30) })).id,
        {
          positionId: teacher,
          programId: w.program,
          startDate: d(-30),
          kind: 'SUPPLY_POOL',
        },
      )
    ).id;
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, {
      releaseState: 'RELEASED',
      localStartTime: '08:30',
      localEndTime: '11:00',
    });
    await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    await cover(admin, q.id, {
      substituteAssignmentId: second,
      localStartTime: '10:00',
      localEndTime: '11:00',
    });
    s.problem(
      await coverCall(admin, q.id, {
        substituteAssignmentId: second,
        localStartTime: '09:30',
        localEndTime: '10:30',
      }),
      409,
      'CONFLICT',
    );
    await published(admin, w.program, date);
    expect(await projection(o.id)).toMatchObject({ holder: ['11:00-15:30'], uncovered: [] });
    // Direct SQL cannot bypass I4 either (deferred exclusion at commit).
    await expect(
      prisma.$transaction(async (tx) => {
        const id = randomUUID();
        await tx.$executeRaw`
          INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
            holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
            pay_arrangement, status)
          SELECT ${id}::uuid, q.id, q.occurrence_id, q.program_id, q.holder_person_id,
                 ${second}::uuid, ${extra.sub}::uuid, q.start_at, q.end_at, 'TO_BE_DETERMINED', 'DRAFT'
          FROM coverage_requirements q WHERE q.id = ${q.id}::uuid`;
        await tx.$executeRaw`
          INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
            substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
            status, self_prepared, change_reason)
          SELECT id, revision, requirement_id, substitute_assignment_id, substitute_person_id,
                 start_at, end_at, pay_arrangement, status, self_prepared, 'CREATED'
          FROM coverage_assignments WHERE id = ${id}::uuid`;
      }),
    ).rejects.toThrow(/coverage_assignments_requirement_no_overlap|exclusion/);
  });

  it('SA91 EXPLORING allows overlapping PROPOSED candidates but no DRAFT; Q2 stage needs a released request', async () => {
    const w = await world();
    const other = await world();
    const otherSub = (
      await s.assignment(
        owner,
        (await s.engagement(owner, other.sub, { kind: 'EMPLOYMENT', startDate: d(-30) })).id,
        {
          positionId: teacher,
          programId: w.program,
          startDate: d(-30),
          kind: 'SUPPLY_POOL',
        },
      )
    ).id;
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id);
    const a = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    const b = await cover(admin, q.id, {
      substituteAssignmentId: otherSub,
      localStartTime: '08:30',
      localEndTime: '12:00',
    });
    expect([a.status, b.status]).toEqual(['PROPOSED', 'PROPOSED']);
    s.problem(
      await coverCall(admin, q.id, {
        substituteAssignmentId: otherSub,
        localStartTime: '12:00',
        localEndTime: '13:00',
        status: 'DRAFT',
      }),
      409,
      'CONFLICT',
    );
    expect(
      s.problem(
        await s.call(admin, 'post', `/schedules/coverage-assignments/${a.id}/stage`, {
          version: a.version,
        }),
        409,
        'CONFLICT',
      ).detail,
    ).toMatch(/must be released before coverage can be staged/);
    // Nothing is publishable: proposals are never published (R12.2).
    const pub = await published(admin, w.program, date);
    expect(pub.items).toEqual([]);
    const released = await releaseRequest(admin, q);
    const staged = coverageAssignmentSchema.parse(
      s.ok(
        await s.call(admin, 'post', `/schedules/coverage-assignments/${a.id}/stage`, {
          version: a.version,
        }),
        200,
      ).body,
    );
    expect(staged).toMatchObject({ id: a.id, status: 'DRAFT', pending: true });
    // The other overlapping proposal cannot be staged too (I4 re-checked now).
    s.problem(
      await s.call(admin, 'post', `/schedules/coverage-assignments/${b.id}/stage`, {
        version: b.version,
      }),
      409,
      'CONFLICT',
    );
    expect(released.releaseState).toBe('RELEASED');
    await published(admin, w.program, date);
    expect((await coverageRow(a.id)).status).toBe('CONFIRMED');
    expect((await coverageRow(b.id)).status).toBe('PROPOSED');
  });

  it('SA92 / Q4: a coverage release is staged until published; the holder is never reinstated automatically', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    await published(admin, w.program, date);
    const confirmed = await coverageRow(c.id);
    // Reinstating the holder is refused while confirmed coverage remains.
    const qv = (await requirementRow(q.id)).version;
    expect(
      s.problem(
        await s.call(admin, 'post', `/schedules/coverage-requirements/${q.id}/withdraw`, {
          version: qv,
          reason: 'Back at work (synthetic)',
        }),
        409,
        'CONFLICT',
      ).detail,
    ).toMatch(/never reinstated automatically/);
    const released = coverageAssignmentSchema.parse(
      s.ok(
        await s.call(admin, 'post', `/schedules/coverage-assignments/${c.id}/release`, {
          version: confirmed.version,
          reasonCategory: 'UNAVAILABLE',
        }),
        200,
      ).body,
    );
    expect(released).toMatchObject({
      status: 'RELEASED',
      publishedStatus: 'CONFIRMED',
      pending: true,
    });
    // Still the published truth until publication (Q4).
    expect(await projection(o.id)).toEqual({
      holder: [],
      substitutes: [`${w.sub}:08:30-15:30`],
      uncovered: [],
    });
    await published(admin, w.program, date);
    // The interval reopens as uncovered; the holder stays released (no automatic reinstatement).
    expect(await projection(o.id)).toEqual({
      holder: [],
      substitutes: [],
      uncovered: ['08:30-15:30'],
    });
    const reinstated = coverageRequirementSchema.parse(
      s.ok(
        await s.call(admin, 'post', `/schedules/coverage-requirements/${q.id}/withdraw`, {
          version: (await requirementRow(q.id)).version,
          reason: 'Back at work (synthetic)',
        }),
        200,
      ).body,
    );
    expect(reinstated).toMatchObject({ releaseState: 'WITHDRAWN', pending: true });
    expect(await projection(o.id)).toMatchObject({ holder: [], uncovered: ['08:30-15:30'] });
    await published(admin, w.program, date);
    expect(await projection(o.id)).toEqual({
      holder: ['08:30-15:30'],
      substitutes: [],
      uncovered: [],
    });
  });

  it('withdrawing an EXPLORING request is immediate and cancels its proposals; the §4 cancel route is its alias', async () => {
    const w = await world();
    const { o } = await publishedDuty(w);
    const q = await request(admin, o.id);
    const a = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    const out = coverageRequirementSchema.parse(
      s.ok(
        await s.call(admin, 'post', `/schedules/coverage-requirements/${q.id}/cancel`, {
          version: q.version,
          reason: 'No longer needed (synthetic)',
        }),
        200,
      ).body,
    );
    expect(out).toMatchObject({ releaseState: 'WITHDRAWN', pending: false });
    expect((await coverageRow(a.id)).status).toBe('CANCELLED');
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'coverage.withdrawn', subjectId: q.id },
    });
    expect(audit.details).toMatchObject({ via: 'cancel', reinstatesHolder: false });
    // Stale versions are refused (OCC).
    s.problem(
      await s.call(admin, 'post', `/schedules/coverage-requirements/${q.id}/withdraw`, {
        version: q.version,
        reason: 'again',
      }),
      409,
      'CONFLICT',
    );
  });

  // -------------------------------------------------------------------------
  // Eligibility (structural; before activation) and S12, S14, self-coverage
  // -------------------------------------------------------------------------

  it('SA39 S12: a substitute needs an assignment in the duty program; afterwards the same Person can cover', async () => {
    const w = await world();
    const weekend = await s.program(owner, `Synthetic Weekend ${s.letters()}`);
    const p = await s.person(owner);
    const e = await s.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const weekendAssignment = (
      await s.assignment(owner, e.id, {
        positionId: teacher,
        programId: weekend,
        startDate: d(-30),
      })
    ).id;
    const { o } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const refused = s.problem(
      await coverCall(owner, q.id, {
        substituteAssignmentId: weekendAssignment,
        localStartTime: '08:30',
        localEndTime: '15:30',
      }),
      422,
      'NOT_ELIGIBLE',
    );
    expect(refused.coverageRefusals).toEqual(['WRONG_PROGRAM']);
    const supply = (
      await s.assignment(owner, e.id, {
        positionId: teacher,
        programId: w.program,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    const c = await cover(owner, q.id, {
      substituteAssignmentId: supply,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    expect(c.substitute?.personId).toBe(p);
    expect(await prisma.person.count({ where: { id: p } })).toBe(1);
  });

  it('SA41 S14 and self-coverage: a volunteer never covers paid work; the holder never covers themselves (API and database)', async () => {
    const w = await world({ subKind: 'VOLUNTEER' });
    const { o } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    expect(
      s.problem(
        await coverCall(admin, q.id, {
          substituteAssignmentId: w.subAssignment,
          localStartTime: '08:30',
          localEndTime: '15:30',
        }),
        422,
        'NOT_ELIGIBLE',
      ).coverageRefusals,
    ).toEqual(['VOLUNTEER_FOR_PAID']);
    // The holder's own second assignment in the program.
    const he = await s.engagement(owner, w.holder, { kind: 'TEMPORARY_PAID', startDate: d(-30) });
    const own = (
      await s.assignment(owner, he.id, {
        positionId: teacher,
        programId: w.program,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    expect(
      s.problem(
        await coverCall(admin, q.id, {
          substituteAssignmentId: own,
          localStartTime: '08:30',
          localEndTime: '15:30',
        }),
        422,
        'NOT_ELIGIBLE',
      ).coverageRefusals,
    ).toContain('SELF_COVERAGE');
    for (const [asg, person, rx] of [
      [w.subAssignment, w.sub, /coverage_volunteer/],
      [own, w.holder, /coverage_assignments_not_holder/],
    ] as const) {
      await expect(
        prisma.$executeRaw`
          INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
            holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
            pay_arrangement, status)
          SELECT ${randomUUID()}::uuid, q.id, q.occurrence_id, q.program_id, q.holder_person_id,
                 ${asg}::uuid, ${person}::uuid, q.start_at, q.end_at, 'UNPAID_VOLUNTEER', 'PROPOSED'
          FROM coverage_requirements q WHERE q.id = ${q.id}::uuid`,
      ).rejects.toThrow(rx);
    }
  });

  it('volunteers may cover volunteer duties (S14), with the UNPAID_VOLUNTEER category', async () => {
    const w = await world({ holderKind: 'VOLUNTEER', subKind: 'VOLUNTEER' });
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '12:00',
      payArrangement: 'UNPAID_VOLUNTEER',
    });
    await published(admin, w.program, date);
    expect((await coverageRow(c.id)).status).toBe('CONFIRMED');
  });

  it('S13 tier 3: a different position warns even before activation; the acknowledgement needs a reason', async () => {
    const w = await world({ subPosition: helper });
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const body = {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    };
    expect(
      s.problem(await coverCall(admin, q.id, body), 409, 'WARNINGS_UNACKNOWLEDGED')
        .coverageWarnings,
    ).toEqual(['POSITION_DIFFERENT']);
    s.problem(
      await coverCall(admin, q.id, { ...body, acknowledgeWarnings: ['POSITION_DIFFERENT'] }),
      400,
      'VALIDATION_FAILED',
    );
    const c = await cover(admin, q.id, {
      ...body,
      acknowledgeWarnings: ['POSITION_DIFFERENT'],
      eligibilityAcknowledgementReason: ACK,
    });
    // Stale decisions are not reused: the publisher must acknowledge again, with a reason.
    const blocked = s.problem(
      await publish(admin, w.program, date),
      409,
      'WARNINGS_UNACKNOWLEDGED',
    );
    expect(blocked.publicationWarnings).toEqual([
      { code: 'POSITION_DIFFERENT', subjectIds: [c.id] },
    ]);
    s.problem(
      await publish(admin, w.program, date, { acknowledgeWarnings: ['POSITION_DIFFERENT'] }),
      400,
      'VALIDATION_FAILED',
    );
    await published(admin, w.program, date, {
      acknowledgeWarnings: ['POSITION_DIFFERENT'],
      eligibilityAcknowledgementReason: ACK,
    });
    const snap = (await coverageRow(c.id)).eligibilitySnapshot as Record<string, unknown>;
    expect(snap).toMatchObject({
      positionDifferent: true,
      acknowledged: ['POSITION_DIFFERENT'],
      acknowledgementReason: ACK,
    });
    // S28: the snapshot never changes (database guard).
    await expect(
      prisma.$executeRaw`UPDATE coverage_assignments SET eligibility_snapshot = '{}'::jsonb, version = version + 1 WHERE id = ${c.id}::uuid`,
    ).rejects.toThrow(/immutable/);
  });

  // -------------------------------------------------------------------------
  // Self-involvement (R6), privacy (S15, S20, minors), board and candidates
  // -------------------------------------------------------------------------

  it('R6: the substitute may prepare but never publish their coverage; the holder may only explore', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    const manager = await actorWith(app, ['ADMIN'], 'Synthetic Teacher-Scheduler');
    await prisma.user.update({ where: { id: manager.user.id }, data: { personId: w.sub } });
    const holderManager = await actorWith(app, ['ADMIN'], 'Synthetic Holder-Scheduler');
    await prisma.user.update({
      where: { id: holderManager.user.id },
      data: { personId: w.holder },
    });
    // The holder may explore their own duty, not release it.
    s.problem(
      await s.call(holderManager, 'post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
        reasonCategory: 'TRAINING',
        releaseState: 'RELEASED',
      }),
      403,
      'FORBIDDEN',
    );
    const q = await request(holderManager, o.id);
    expect(q.selfPrepared).toBe(true);
    s.problem(
      await s.call(holderManager, 'post', `/schedules/coverage-requirements/${q.id}/release`, {
        version: q.version,
        reasonCategory: 'TRAINING',
      }),
      403,
      'FORBIDDEN',
    );
    await releaseRequest(admin, q);
    // The substitute drafts their own coverage (prepare yes, decide no).
    const c = await cover(manager, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    expect(c.selfPrepared).toBe(true);
    const blocked = s.problem(await publish(manager, w.program, date), 422, 'PUBLICATION_BLOCKED');
    expect(blocked.publicationProblems).toContainEqual({
      code: 'SELF_INVOLVED',
      subjectType: 'COVERAGE',
      subjectId: c.id,
    });
    const partial = await published(manager, w.program, date, { excludeSelfInvolved: true });
    expect(partial.items).toEqual([]);
    expect(partial.remainingPending).toBeGreaterThanOrEqual(2);
    const queue = s.ok(
      await s.call(admin, 'get', '/schedules/publications/awaiting-other-publisher'),
      200,
    ).body as { items: { subjectId: string }[] };
    expect(queue.items.map((i) => i.subjectId)).toContain(c.id);
    // Another publisher decides, acknowledging that the substitute prepared it (owner decision W).
    expect(
      s.problem(await publish(admin, w.program, date), 409, 'WARNINGS_UNACKNOWLEDGED')
        .publicationWarnings,
    ).toEqual([{ code: 'SELF_PREPARED', subjectIds: [c.id] }]);
    await published(admin, w.program, date, { acknowledgeWarnings: ['SELF_PREPARED'] });
    const confirmed = await coverageRow(c.id);
    expect(confirmed.status).toBe('CONFIRMED');
    // Releasing confirmed coverage is a decision: never by the substitute.
    s.problem(
      await s.call(manager, 'post', `/schedules/coverage-assignments/${c.id}/release`, {
        version: confirmed.version,
        reasonCategory: 'UNAVAILABLE',
      }),
      403,
      'FORBIDDEN',
    );
  });

  it('S15 and minors: pay arrangement needs read_coverage_terms; age-protected substitutes need read_minors', async () => {
    const w = await world({ holderKind: 'VOLUNTEER', subKind: 'VOLUNTEER' });
    const minor = await s.person(owner, 'KNOWN_MINOR');
    const me = await s.engagement(owner, minor, { kind: 'VOLUNTEER', startDate: d(-30) });
    const minorAssignment = (
      await s.assignment(owner, me.id, {
        positionId: teacher,
        programId: w.program,
        startDate: d(-30),
      })
    ).id;
    const scheduler = await customRole(
      app,
      'Program Scheduler',
      ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
      ['PROGRAM'],
    );
    const user = await createTestUser(app, { displayName: 'Synthetic Program Scheduler' });
    await grantRole(app, user.id, { id: scheduler }, 'PROGRAM', { scopeId: w.program });
    const pm: Actor = { user, session: await signIn(app, user) };
    const { o, date } = await publishedDuty(w);
    const q = await request(pm, o.id, { releaseState: 'RELEASED' });
    // The minor is not a candidate for the program scheduler and cannot be named.
    const cands = coverageCandidatesResponseSchema.parse(
      s.ok(await s.call(pm, 'get', `/schedules/coverage-requirements/${q.id}/candidates`), 200)
        .body,
    );
    expect(cands.items.map((c) => c.assignmentId)).toContain(w.subAssignment);
    expect(cands.items.map((c) => c.assignmentId)).not.toContain(minorAssignment);
    s.problem(
      await coverCall(pm, q.id, {
        substituteAssignmentId: minorAssignment,
        localStartTime: '08:30',
        localEndTime: '10:00',
      }),
      404,
      'NOT_FOUND',
    );
    // The owner may (organization scope, read_minors).
    const minorCover = await cover(owner, q.id, {
      substituteAssignmentId: minorAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
      payArrangement: 'UNPAID_VOLUNTEER',
    });
    const c = await cover(pm, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '10:00',
      localEndTime: '15:30',
      payArrangement: 'UNPAID_VOLUNTEER',
    });
    // No read_coverage_terms: the category is withheld from the scheduler who set it (P34B-11).
    expect(c).toMatchObject({ payArrangement: null, termsWithheld: true });
    const board = coverageBoardResponseSchema.parse(
      s.ok(
        await s.call(
          pm,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    const shown = board.items[0]?.coverage ?? [];
    expect(shown.find((x) => x.id === minorCover.id)).toMatchObject({
      substitute: null,
      substituteWithheld: true,
      substituteAssignmentId: null,
    });
    expect(shown.find((x) => x.id === c.id)).toMatchObject({ substituteWithheld: false });
    const asAdmin = coverageBoardResponseSchema.parse(
      s.ok(
        await s.call(
          admin,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    expect(asAdmin.items[0]?.coverage.find((x) => x.id === c.id)?.payArrangement).toBe(
      'UNPAID_VOLUNTEER',
    );
    // The program scheduler cannot publish an item involving a Person they cannot see.
    const pub = await published(pm, w.program, date);
    expect(pub.items).toEqual([]);
    // Review M1: a response the scheduler receives never evaluates a withheld substitute.
    const later = await duty(w.holderAssignment, nextDay(), '09:00', '10:00');
    const q2 = await request(pm, later.id);
    await cover(owner, q2.id, {
      substituteAssignmentId: minorAssignment,
      localStartTime: '09:00',
      localEndTime: '10:00',
      payArrangement: 'UNPAID_VOLUNTEER',
    });
    const released = await releaseRequest(pm, q2);
    expect(released.coverage).toHaveLength(1);
    expect(released.coverage[0]).toMatchObject({
      substituteWithheld: true,
      substituteAssignmentId: null,
      eligibility: null,
      conflicts: null,
    });
    expect(JSON.stringify(released)).not.toContain(minorAssignment);
  });

  it('candidates: eligibility, availability (I5) and busy times only for other programs (S29)', async () => {
    const w = await world();
    const other = await s.program(owner, `Synthetic Other ${s.letters()}`);
    const oe = await s.engagement(owner, w.sub, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const otherAssignment = (
      await s.assignment(owner, oe.id, { positionId: teacher, programId: other, startDate: d(-30) })
    ).id;
    const { o, date } = await publishedDuty(w);
    await s.duty(owner, {
      assignmentId: otherAssignment,
      localDate: date,
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const page = coverageCandidatesResponseSchema.parse(
      s.ok(
        await s.call(admin, 'get', `/schedules/coverage-requirements/${q.id}/candidates?limit=1`),
        200,
      ).body,
    );
    expect(page.items).toHaveLength(1);
    const all = coverageCandidatesResponseSchema.parse(
      s.ok(await s.call(admin, 'get', `/schedules/coverage-requirements/${q.id}/candidates`), 200)
        .body,
    );
    const mine = all.items.find((c) => c.assignmentId === w.subAssignment);
    expect(mine).toMatchObject({ unavailable: false, eligibility: { refusals: [], warnings: [] } });
    expect(mine?.conflicts).toHaveLength(1);
    expect(Object.keys(mine?.conflicts[0] ?? {}).sort()).toEqual([
      'authorized',
      'endAt',
      'startAt',
    ]);
    expect(all.items.map((c) => c.person.personId)).not.toContain(w.holder);
  });

  // -------------------------------------------------------------------------
  // Publication atomicity, overlaps (Q3), cancellation (SA43), DB invariants
  // -------------------------------------------------------------------------

  it('atomic publication: a blocked publication publishes neither the duty change, the request nor the coverage', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    // A pending duty change in the same unit plus the coverage.
    s.ok(
      await s.call(admin, 'patch', `/schedules/occurrences/${o.id}`, {
        version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).version,
        label: 'Room 12',
        reason: 'Room change (synthetic)',
      }),
      200,
    );
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const otherProgram = await s.program(owner, `Synthetic Other ${s.letters()}`);
    const oe = await s.engagement(owner, w.sub, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const otherAssignment = (
      await s.assignment(owner, oe.id, {
        positionId: teacher,
        programId: otherProgram,
        startDate: d(-30),
      })
    ).id;
    const busy = await s.duty(owner, {
      assignmentId: otherAssignment,
      localDate: date,
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    await published(admin, otherProgram, date);
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    const blocked = s.problem(await publish(admin, w.program, date), 422, 'PUBLICATION_BLOCKED');
    expect(blocked.publicationProblems).toContainEqual({
      code: 'OVERLAP_UNAUTHORIZED',
      subjectType: 'COVERAGE',
      subjectId: c.id,
    });
    expect((await requirementRow(q.id)).publishedRevision).toBeNull();
    expect((await coverageRow(c.id)).status).toBe('DRAFT');
    const dutyNow = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } });
    expect(dutyNow.publishedRevision).not.toBe(dutyNow.revision);
    // Q3: a ONE_TIME authorization naming the coverage and the duty lets it publish.
    const auth = s.ok(
      await s.call(owner, 'post', '/schedules/overlap-authorizations', {
        personId: w.sub,
        assignmentAId: w.subAssignment,
        assignmentBId: otherAssignment,
        kind: 'ONE_TIME',
        occurrenceIds: [busy.id],
        coverageIds: [c.id],
        compatibilityStatement: 'The other duty is a phone check-in (synthetic).',
        reason: 'Synthetic one-time approval',
      }),
      201,
    ).body as { id: string; coverage: { coverageId: string }[] };
    expect(auth.coverage.map((x) => x.coverageId)).toEqual([c.id]);
    const pub = await published(admin, w.program, date);
    expect(pub.items.map((i) => i.subjectType).sort()).toEqual([
      'COVERAGE',
      'COVERAGE_REQUIREMENT',
      'OCCURRENCE',
    ]);
  });

  it('Q3: moving or extending the other duty beyond its approved interval needs a new authorization', async () => {
    const w = await world();
    const otherProgram = await s.program(owner, `Synthetic Other ${s.letters()}`);
    const oe = await s.engagement(owner, w.sub, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const otherAssignment = (
      await s.assignment(owner, oe.id, {
        positionId: teacher,
        programId: otherProgram,
        startDate: d(-30),
      })
    ).id;
    const { o, date } = await publishedDuty(w);
    const busy = await s.duty(owner, {
      assignmentId: otherAssignment,
      localDate: date,
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    await published(admin, otherProgram, date);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    s.ok(
      await s.call(owner, 'post', '/schedules/overlap-authorizations', {
        personId: w.sub,
        assignmentAId: w.subAssignment,
        assignmentBId: otherAssignment,
        kind: 'ONE_TIME',
        occurrenceIds: [busy.id],
        coverageIds: [c.id],
        compatibilityStatement: 'Synthetic compatibility',
        reason: 'Synthetic one-time approval',
      }),
      201,
    );
    await published(admin, w.program, date);
    // Extend the other duty: no longer within its approved interval.
    s.ok(
      await s.call(admin, 'patch', `/schedules/occurrences/${busy.id}`, {
        version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: busy.id } }))
          .version,
        localStartTime: '09:00',
        localEndTime: '11:00',
        reason: 'Longer (synthetic)',
      }),
      200,
    );
    const blocked = s.problem(await publish(admin, otherProgram, date), 422, 'PUBLICATION_BLOCKED');
    expect(blocked.publicationProblems?.map((p) => p.code)).toContain('OVERLAP_UNAUTHORIZED');
    // Shortening stays within the approval.
    s.ok(
      await s.call(admin, 'patch', `/schedules/occurrences/${busy.id}`, {
        version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: busy.id } }))
          .version,
        localStartTime: '09:15',
        localEndTime: '09:45',
        reason: 'Shorter (synthetic)',
      }),
      200,
    );
    await published(admin, otherProgram, date);
  });

  it('SA43: cancelling a duty cancels its requests and releases its coverage, all published together; history kept', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '12:00',
    });
    await published(admin, w.program, date);
    s.ok(
      await s.call(admin, 'post', `/schedules/occurrences/${o.id}/cancel`, {
        version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).version,
        reasonCategory: 'SCHEDULE_CHANGE',
        reason: 'Class cancelled (synthetic)',
      }),
      200,
    );
    expect(await requirementRow(q.id)).toMatchObject({
      releaseState: 'CANCELLED',
      publishedReleaseState: 'RELEASED',
    });
    expect(await coverageRow(c.id)).toMatchObject({
      status: 'RELEASED',
      publishedStatus: 'CONFIRMED',
    });
    // Re-review of L2: the cancellation cannot be discarded once it has cascaded to published
    // coverage. Restoring only the duty would leave the request's cancellation and the coverage's
    // release pending on a live duty. Nothing changes.
    const discard = s.problem(
      await s.call(admin, 'post', `/schedules/occurrences/${o.id}/discard-change`, {
        version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).version,
      }),
      409,
      'CONFLICT',
    );
    expect(discard.detail).toMatch(/cancelled published coverage/);
    expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      status: 'CANCELLED',
    });
    const pub = await published(admin, w.program, date);
    expect(pub.items.map((i) => `${i.subjectType}:${i.change}`).sort()).toEqual([
      'COVERAGE:CANCELLED',
      'COVERAGE_REQUIREMENT:CANCELLED',
      'OCCURRENCE:CANCELLED',
    ]);
    expect(await projection(o.id)).toEqual({ holder: [], substitutes: [], uncovered: [] });
    expect(await prisma.coverageAssignmentRevision.count({ where: { coverageId: c.id } })).toBe(3);
  });

  it('R2/§9.6: shortening a duty so its coverage falls outside it is 409 COVERAGE_OUTSIDE_DUTY (API and database)', async () => {
    const w = await world();
    const { o } = await publishedDuty(w);
    await request(admin, o.id, {
      releaseState: 'RELEASED',
      localStartTime: '14:00',
      localEndTime: '15:30',
    });
    s.problem(
      await s.call(admin, 'patch', `/schedules/occurrences/${o.id}`, {
        version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).version,
        localStartTime: '08:30',
        localEndTime: '12:00',
        reason: 'Shorter (synthetic)',
      }),
      409,
      'COVERAGE_OUTSIDE_DUTY',
    );
    // Direct SQL is refused at commit too (I3 containment trigger).
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          WITH u AS (UPDATE shift_occurrences SET end_at = start_at + interval '1 hour',
                       local_end_time = local_start_time + interval '1 hour',
                       revision = revision + 1, version = version + 1
                     WHERE id = ${o.id}::uuid RETURNING *)
          INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
            program_id, position_id, work_location_id, template_id, slot_id,
            succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
            end_day_offset, start_at, end_at, dst_flags, label, detached, status, self_prepared,
            change_reason)
          SELECT id, revision, assignment_id, person_id, program_id, position_id,
                 work_location_id, template_id, slot_id, succeeds_occurrence_id, origin,
                 local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
                 dst_flags, label, detached, status, self_prepared, 'EDITED' FROM u`;
      }),
    ).rejects.toThrow(/coverage_outside_duty/);
  });

  it('database invariants: I3 overlapping requests, CONFIRMED without RELEASED, no publication item, append-only history', async () => {
    const w = await world();
    const { o } = await publishedDuty(w);
    const q = await request(admin, o.id, { localStartTime: '08:30', localEndTime: '11:00' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    s.problem(
      await s.call(admin, 'post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
        reasonCategory: 'OTHER',
        localStartTime: '10:00',
        localEndTime: '12:00',
      }),
      409,
      'CONFLICT',
    );
    // I3 by direct SQL: a second live request overlapping the first is refused at commit.
    await expect(
      prisma.$transaction(async (tx) => {
        const id = randomUUID();
        await tx.$executeRaw`
          INSERT INTO coverage_requirements (id, occurrence_id, program_id, holder_assignment_id,
            holder_person_id, start_at, end_at, reason_category, release_state, updated_at)
          SELECT ${id}::uuid, occurrence_id, program_id, holder_assignment_id, holder_person_id,
                 start_at + interval '30 minutes', end_at, 'OTHER', 'EXPLORING', now()
          FROM coverage_requirements WHERE id = ${q.id}::uuid`;
        await tx.$executeRaw`
          INSERT INTO coverage_requirement_revisions (requirement_id, revision, occurrence_id,
            start_at, end_at, reason_category, release_state, self_prepared, change_reason)
          SELECT id, 1, occurrence_id, start_at, end_at, reason_category, release_state, false, 'CREATED'
          FROM coverage_requirements WHERE id = ${id}::uuid`;
      }),
    ).rejects.toThrow(/coverage_requirements_no_overlap|exclusion/);
    // Coverage outside its request: refused by the API (400) and the database.
    s.problem(
      await coverCall(admin, q.id, {
        substituteAssignmentId: w.subAssignment,
        localStartTime: '10:30',
        localEndTime: '11:30',
      }),
      400,
      'VALIDATION_FAILED',
    );
    await expect(
      prisma.$transaction(async (tx) => {
        const id = randomUUID();
        await tx.$executeRaw`
          INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
            holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
            pay_arrangement, status)
          SELECT ${id}::uuid, q.id, q.occurrence_id, q.program_id, q.holder_person_id,
                 ${w.subAssignment}::uuid, ${w.sub}::uuid, q.end_at, q.end_at + interval '30 minutes',
                 'TO_BE_DETERMINED', 'PROPOSED'
          FROM coverage_requirements q WHERE q.id = ${q.id}::uuid`;
        await tx.$executeRaw`
          INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
            substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
            status, self_prepared, change_reason)
          SELECT id, 1, requirement_id, substitute_assignment_id, substitute_person_id, start_at,
                 end_at, pay_arrangement, status, false, 'CREATED'
          FROM coverage_assignments WHERE id = ${id}::uuid`;
      }),
    ).rejects.toThrow(/coverage_outside_duty/);
    // A DRAFT for an EXPLORING request (R12) is refused at commit.
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE coverage_assignments SET status = 'DRAFT', revision = revision + 1, version = version + 1 WHERE id = ${c.id}::uuid`;
        await tx.$executeRaw`
          INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
            substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
            status, self_prepared, change_reason)
          SELECT id, revision, requirement_id, substitute_assignment_id, substitute_person_id,
                 start_at, end_at, pay_arrangement, status, self_prepared, 'STAGED'
          FROM coverage_assignments WHERE id = ${c.id}::uuid`;
      }),
    ).rejects.toThrow(/coverage_not_released/);
    // A published revision without its publication item.
    await expect(
      prisma.$executeRaw`UPDATE coverage_requirements SET release_state = 'RELEASED', published_revision = 1,
        published_release_state = 'RELEASED', published_start_at = start_at, published_end_at = end_at,
        version = version + 1 WHERE id = ${q.id}::uuid`,
    ).rejects.toThrow(/check|schedule_revision|schedule_publication|EXPLORING/i);
    await expect(
      prisma.$executeRaw`UPDATE coverage_requirement_revisions SET reason_note = 'x' WHERE requirement_id = ${q.id}::uuid`,
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.$executeRaw`DELETE FROM coverage_assignments WHERE id = ${c.id}::uuid`,
    ).rejects.toThrow(/never deleted/);
    // Immutable interval.
    await expect(
      prisma.$executeRaw`UPDATE coverage_assignments SET end_at = end_at + interval '1 minute', version = version + 1 WHERE id = ${c.id}::uuid`,
    ).rejects.toThrow(/immutable/);
  });

  it('idempotency and audit: a replayed creation returns the same request; actions are audited', async () => {
    const w = await world();
    const { o } = await publishedDuty(w);
    const key = randomUUID();
    const body = {
      reasonCategory: 'LEAVE',
      note: 'Leave (synthetic) postgres://scheduler:hunter2@db.example/hr',
    };
    const first = s.ok(
      await s.call(
        admin,
        'post',
        `/schedules/occurrences/${o.id}/coverage-requirements`,
        body,
        key,
      ),
      201,
    );
    const again = await s.call(
      admin,
      'post',
      `/schedules/occurrences/${o.id}/coverage-requirements`,
      body,
      key,
    );
    expect(again.status).toBe(201);
    expect((again.body as { id: string }).id).toBe((first.body as { id: string }).id);
    expect(await prisma.coverageRequirement.count({ where: { occurrenceId: o.id } })).toBe(1);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'coverage.requested', subjectId: (first.body as { id: string }).id },
    });
    expect(audit.details).toMatchObject({ releaseState: 'EXPLORING', reasonCategory: 'LEAVE' });
    // Review M2: the audit reason is the redacted note, never the raw text.
    expect(audit.reason).toContain('Leave (synthetic)');
    expect(audit.reason).not.toContain('hunter2');
    expect((await requirementRow((first.body as { id: string }).id)).reasonNote).not.toContain(
      'hunter2',
    );
    // The note is stored redacted and never returned.
    expect(JSON.stringify(first.body)).not.toContain('Leave (synthetic)');
    // Review L3: a missing request and a request on a duty the caller cannot see are the same 404.
    const missing = s.problem(
      await s.call(admin, 'post', `/schedules/coverage-requirements/${randomUUID()}/release`, {
        version: 1,
        reasonCategory: 'LEAVE',
      }),
      404,
      'NOT_FOUND',
    );
    expect(missing.detail).toBe('No coverage request with this ID.');
    expect(
      s.problem(
        await s.call(
          admin,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${d(1)}&to=${d(2)}&cursor=${Buffer.from(JSON.stringify({ t: '1', id: randomUUID() })).toString('base64url')}`,
        ),
        400,
        'VALIDATION_FAILED',
      ).code,
    ).toBe('VALIDATION_FAILED');
    // Re-review of L4: every cursor PostgreSQL would reject is a 400, never a database error:
    // a date that does not exist (Date.parse accepts it), year 0000, and a malformed UUID.
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const cursor of [
      { t: '2026-02-30T00:00:00.000Z', id: randomUUID() },
      { t: '2026-04-31T10:00:00.000Z', id: randomUUID() },
      { t: '0000-01-01T00:00:00.000Z', id: randomUUID() },
      { t: '2026-01-01T00:00:00.000Z', id: '-'.repeat(36) },
    ]) {
      const bad = s.problem(
        await s.call(
          admin,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${d(1)}&to=${d(2)}&cursor=${enc(cursor)}`,
        ),
        400,
        'VALIDATION_FAILED',
      );
      expect(JSON.stringify(bad)).toMatch(/cursor/);
    }
    // The candidates' name cursor: a NUL character (refused by PostgreSQL text) or a bad UUID.
    // Control: a well-formed cursor is accepted, so each 400 below is the cursor's own.
    s.ok(
      await s.call(
        admin,
        'get',
        `/schedules/coverage-requirements/${(first.body as { id: string }).id}/candidates?cursor=${enc({ n: 'Name', id: randomUUID() })}`,
      ),
      200,
    );
    for (const cursor of [
      { n: 'a\u0000b', id: randomUUID() },
      { n: 'Name', id: '-'.repeat(36) },
    ]) {
      const bad = s.problem(
        await s.call(
          admin,
          'get',
          `/schedules/coverage-requirements/${(first.body as { id: string }).id}/candidates?cursor=${enc(cursor)}`,
        ),
        400,
        'VALIDATION_FAILED',
      );
      expect(JSON.stringify(bad)).toMatch(/cursor/);
    }
  });

  // -------------------------------------------------------------------------
  // Workforce impact (R4.3): H2, H3 and S1
  // -------------------------------------------------------------------------

  it('SA71 / SA72: ending the holder attributes covered parts to substitutes and cancels the rest', async () => {
    const w = await world();
    const full = await publishedDuty(w);
    const part = await publishedDuty(w);
    const q1 = await request(admin, full.o.id, { releaseState: 'RELEASED' });
    const c1 = await cover(admin, q1.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    await published(admin, w.program, full.date);
    const q2 = await request(admin, part.o.id, {
      releaseState: 'RELEASED',
      localStartTime: '08:30',
      localEndTime: '11:00',
    });
    const c2 = await cover(admin, q2.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    await published(admin, w.program, part.date);
    const endDate = d(1);
    const refused = s.problem(
      await endAssignment(admin, w.holderAssignment, {
        version: await assignmentVersion(app, w.holderAssignment),
        endDate,
      }),
      409,
      'SCHEDULE_IMPACT',
    );
    const token = refused.scheduleImpact?.impactToken as string;
    const preview = s.ok(
      await s.call(
        admin,
        'get',
        `/assignments/${w.holderAssignment}/schedule-impact?change=END&date=${endDate}`,
      ),
      200,
    ).body as {
      counts: Record<string, number>;
      categories: Record<string, { occurrenceId: string }[]>;
    };
    expect(preview.counts).toMatchObject({ partlyCovered: 1, fullyCovered: 1 });
    expect(preview.categories.H3?.map((x) => x.occurrenceId)).toEqual([full.o.id]);
    expect(preview.categories.H2?.map((x) => x.occurrenceId)).toEqual([part.o.id]);
    // Incomplete resolutions are refused.
    s.problem(
      await endAssignment(
        admin,
        w.holderAssignment,
        {
          version: await assignmentVersion(app, w.holderAssignment),
          endDate,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            uncovered: { action: 'CANCEL' },
          },
        },
        randomUUID(),
      ),
      400,
      'VALIDATION_FAILED',
    );
    s.ok(
      await endAssignment(
        admin,
        w.holderAssignment,
        {
          version: await assignmentVersion(app, w.holderAssignment),
          endDate,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' },
            partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: { action: 'CANCEL' } },
          },
        },
        randomUUID(),
      ),
      200,
    );
    for (const [orig, cov] of [
      [full.o.id, c1.id],
      [part.o.id, c2.id],
    ] as const) {
      expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: orig } })).toMatchObject(
        {
          status: 'CANCELLED',
          publishedLive: false,
        },
      );
      const covRow = await coverageRow(cov);
      expect(covRow).toMatchObject({ status: 'SUPERSEDED', publishedStatus: 'SUPERSEDED' });
      expect(covRow.eligibilitySnapshot).not.toBeNull();
      const successor = await prisma.shiftOccurrence.findUniqueOrThrow({
        where: { id: covRow.successorOccurrenceId as string },
      });
      expect(successor).toMatchObject({
        assignmentId: w.subAssignment,
        personId: w.sub,
        origin: 'SUCCESSION',
        succeedsOccurrenceId: orig,
      });
      expect(successor.startAt).toEqual(covRow.startAt);
      expect(successor.endAt).toEqual(covRow.endAt);
    }
    expect((await requirementRow(q1.id)).releaseState).toBe('SUPERSEDED');
  });

  it('SA45 (r) / SA73: the substitute assignment ending releases its coverage; the holder stays released; a coverage change makes the token stale', async () => {
    const w = await world();
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    const endDate = d(1);
    const token = s.problem(
      await endAssignment(admin, w.subAssignment, {
        version: await assignmentVersion(app, w.subAssignment),
        endDate,
      }),
      409,
      'SCHEDULE_IMPACT',
    ).scheduleImpact?.impactToken as string;
    // Coverage confirmed between preview and submit: the token is stale (SA73).
    await published(admin, w.program, date);
    s.problem(
      await endAssignment(
        admin,
        w.subAssignment,
        {
          version: await assignmentVersion(app, w.subAssignment),
          endDate,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            providedCoverage: { action: 'RELEASE' },
          },
        },
        randomUUID(),
      ),
      409,
      'SCHEDULE_IMPACT_CHANGED',
    );
    const fresh = s.problem(
      await endAssignment(admin, w.subAssignment, {
        version: await assignmentVersion(app, w.subAssignment),
        endDate,
      }),
      409,
      'SCHEDULE_IMPACT',
    ).scheduleImpact?.impactToken as string;
    s.ok(
      await endAssignment(
        admin,
        w.subAssignment,
        {
          version: await assignmentVersion(app, w.subAssignment),
          endDate,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: fresh,
            providedCoverage: { action: 'RELEASE' },
          },
        },
        randomUUID(),
      ),
      200,
    );
    expect(await coverageRow(c.id)).toMatchObject({
      status: 'RELEASED',
      publishedStatus: 'RELEASED',
    });
    expect(await projection(o.id)).toEqual({
      holder: [],
      substitutes: [],
      uncovered: ['08:30-15:30'],
    });
  });

  it('P34B-8: moving future duties with coverage requests is refused', async () => {
    const w = await world();
    const { o } = await publishedDuty(w);
    await request(admin, o.id);
    const he = await s.engagement(owner, w.holder, { kind: 'TEMPORARY_PAID', startDate: d(-30) });
    const target = (
      await s.assignment(owner, he.id, {
        positionId: helper,
        programId: w.program,
        startDate: d(-30),
      })
    ).id;
    s.problem(
      await s.call(
        admin,
        'post',
        `/schedules/assignments/${w.holderAssignment}/move-future-duties`,
        {
          acknowledgeWarnings: [UNDELIVERABLE],
          version: await assignmentVersion(app, w.holderAssignment),
          toAssignmentId: target,
          fromDate: d(1),
          previewToken: await movePreviewToken(app, admin, w.holderAssignment, target, d(1)),
          reason: 'Position change (synthetic)',
        },
        randomUUID(),
      ),
      409,
      'CONFLICT',
    );
  });

  // -------------------------------------------------------------------------
  // Concurrency (SA54; deterministic: the holder's Person lock serializes)
  // -------------------------------------------------------------------------

  it('SA54: two managers covering the same interval at once: exactly one succeeds (6 laps)', async () => {
    for (let lap = 0; lap < 6; lap++) {
      const w = await world();
      const extra = await s.person(owner);
      const ee = await s.engagement(owner, extra, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const second = (
        await s.assignment(owner, ee.id, {
          positionId: teacher,
          programId: w.program,
          startDate: d(-30),
          kind: 'SUPPLY_POOL',
        })
      ).id;
      const { o } = await publishedDuty(w);
      const q = await request(admin, o.id, { releaseState: 'RELEASED' });
      const results = await Promise.all([
        coverCall(admin, q.id, {
          substituteAssignmentId: w.subAssignment,
          localStartTime: '09:00',
          localEndTime: '11:00',
        }),
        coverCall(owner, q.id, {
          substituteAssignmentId: second,
          localStartTime: '10:00',
          localEndTime: '12:00',
        }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(
        await prisma.coverageAssignment.count({ where: { requirementId: q.id, status: 'DRAFT' } }),
      ).toBe(1);
    }
  }, 120_000);

  it('a coverage release racing a publication: the outcome is one of the serial orders (5 laps)', async () => {
    for (let lap = 0; lap < 5; lap++) {
      const w = await world();
      const { o, date } = await publishedDuty(w);
      const q = await request(admin, o.id, { releaseState: 'RELEASED' });
      const c = await cover(admin, q.id, {
        substituteAssignmentId: w.subAssignment,
        localStartTime: '08:30',
        localEndTime: '15:30',
      });
      await published(admin, w.program, date);
      const v = (await coverageRow(c.id)).version;
      // A second pending change in the program to publish concurrently.
      const other = await duty(w.holderAssignment, date, '16:00', '17:00');
      // Batch 3.6 (G7): the publisher reviewed the preview before the race.
      const reviewed = await withPreviewToken(
        s,
        owner,
        ackUndeliverable({ programId: w.program, from: date, to: date }),
      );
      const [rel, pub] = await Promise.all([
        s.call(admin, 'post', `/schedules/coverage-assignments/${c.id}/release`, {
          version: v,
          reasonCategory: 'UNAVAILABLE',
        }),
        s.call(owner, 'post', '/schedules/publications', reviewed, randomUUID()),
      ]);
      expect(rel.status).toBe(200);
      const row = await coverageRow(c.id);
      // The release is never published unreviewed: either the publication went first (the
      // release stays pending), or the release went first and the reviewed preview is stale
      // (nothing published at all).
      expect(row).toMatchObject({ status: 'RELEASED', publishedStatus: 'CONFIRMED' });
      if (pub.status === 201) {
        const items = publicationSchema.parse(pub.body).items;
        expect(items.some((i) => i.subjectId === c.id)).toBe(false);
        expect(items.some((i) => i.subjectId === other.id)).toBe(true);
      } else {
        s.problem(pub, 409, 'PUBLICATION_PREVIEW_STALE');
        expect(
          (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: other.id } }))
            .publishedRevision,
        ).toBeNull();
      }
      // Reviewed again, everything left publishes.
      const rest = await published(owner, w.program, date);
      expect(rest.items.some((i) => i.subjectId === c.id)).toBe(true);
    }
  }, 120_000);

  // -------------------------------------------------------------------------
  // Deterministic races (a held lock parks the requests in a known order; no sleeps)
  // -------------------------------------------------------------------------

  /**
   * Holds `lock` in a raw transaction, sends each request in turn and waits until it is parked
   * on that lock (pg_locks ungranted AND wait_event_type = 'Lock'), then commits. PostgreSQL
   * grants the queued requests in arrival order, so the outcome is the serial order given.
   */
  async function inOrder(
    lock: (c: pg.Client) => Promise<void>,
    waiting: (pid: number) => Promise<number>,
    sends: (() => Promise<request.Response>)[],
  ): Promise<request.Response[]> {
    const holder = await connectForRaces(scratch.url);
    try {
      await holder.query('BEGIN');
      await lock(holder);
      const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid as number;
      const pending: Promise<request.Response>[] = [];
      for (const [i, send] of sends.entries()) {
        // supertest requests are lazy: `.then` sends it now.
        pending.push(send().then((r) => r));
        const deadline = Date.now() + 15_000;
        while ((await waiting(pid)) < i + 1) {
          if (Date.now() > deadline) throw new Error('a request never reached the lock');
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      await holder.query('COMMIT');
      return await Promise.all(pending);
    } finally {
      await holder.end();
    }
  }

  /** Backends parked on a lock (any kind) other than the holder's own. */
  const parked = async (pid: number) =>
    Number(
      (
        await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(DISTINCT l.pid) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND l.pid <> ${pid}
            AND a.wait_event_type = 'Lock'
            AND a.datname = current_database()`
      )[0]?.n ?? 0n,
    );

  it('release racing publication, both orders (holder Person lock; 3 laps each)', async () => {
    for (const order of ['release-first', 'publish-first'] as const) {
      for (let lap = 0; lap < 3; lap++) {
        const w = await world();
        const { o, date } = await publishedDuty(w);
        const q = await request(admin, o.id, { releaseState: 'RELEASED' });
        const c = await cover(admin, q.id, {
          substituteAssignmentId: w.subAssignment,
          localStartTime: '08:30',
          localEndTime: '15:30',
        });
        await published(admin, w.program, date);
        const v = (await coverageRow(c.id)).version;
        // A pending change of the holder, so the publication needs the holder's Person lock too.
        const other = await duty(w.holderAssignment, date, '16:00', '17:00');
        const release = () =>
          s.call(admin, 'post', `/schedules/coverage-assignments/${c.id}/release`, {
            version: v,
            reasonCategory: 'UNAVAILABLE',
          });
        const pub = () => publish(owner, w.program, date);
        const [first, second] = await inOrder(
          async (h) => {
            await h.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [w.holder]);
          },
          parked,
          order === 'release-first' ? [release, pub] : [pub, release],
        );
        const [rel, p] = order === 'release-first' ? [first, second] : [second, first];
        expect(rel?.status).toBe(200);
        const row = await coverageRow(c.id);
        expect(row.status).toBe('RELEASED');
        // Both serial orders leave the release unpublished. Publish first: it stays pending.
        // Release first (Batch 3.6, G7): the publication was reviewed before the release, so it
        // is refused as stale and publishes nothing; the holder's other duty stays pending.
        expect(row.publishedStatus).toBe('CONFIRMED');
        if (order === 'release-first') {
          s.problem(p as request.Response, 409, 'PUBLICATION_PREVIEW_STALE');
          expect(
            (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: other.id } }))
              .publishedRevision,
          ).toBeNull();
          // Reviewed again, the release and the other duty publish together.
          const again = await published(owner, w.program, date);
          expect(again.items.map((i) => i.subjectId)).toEqual(
            expect.arrayContaining([c.id, other.id]),
          );
          expect((await coverageRow(c.id)).publishedStatus).toBe('RELEASED');
        } else {
          expect(p?.status).toBe(201);
          expect(publicationSchema.parse(p?.body).items.map((i) => i.subjectId)).toContain(
            other.id,
          );
        }
      }
    }
  }, 120_000);

  it('the substitute assignment ending while a publication confirms its coverage: serialized both ways (access lock)', async () => {
    for (const order of ['publish-first', 'end-first'] as const) {
      const w = await world();
      const { o, date } = await publishedDuty(w);
      const q = await request(admin, o.id, { releaseState: 'RELEASED' });
      const c = await cover(admin, q.id, {
        substituteAssignmentId: w.subAssignment,
        localStartTime: '08:30',
        localEndTime: '15:30',
      });
      const endDate = d(1);
      const token = s.problem(
        await endAssignment(admin, w.subAssignment, {
          version: await assignmentVersion(app, w.subAssignment),
          endDate,
        }),
        409,
        'SCHEDULE_IMPACT',
      ).scheduleImpact?.impactToken as string;
      const version = await assignmentVersion(app, w.subAssignment);
      const end = () =>
        endAssignment(
          admin,
          w.subAssignment,
          {
            version,
            endDate,
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              providedCoverage: { action: 'RELEASE' },
            },
          },
          randomUUID(),
        );
      const pub = () => publish(owner, w.program, date);
      const res = await inOrder(
        async (h) => {
          await h.query('SELECT pg_advisory_xact_lock($1::bigint)', [
            ACCESS_CONTROL_LOCK_KEY.toString(),
          ]);
        },
        parked,
        order === 'publish-first' ? [pub, end] : [end, pub],
      );
      if (order === 'publish-first') {
        expect(res.map((r) => r.status)).toEqual([201, 409]);
        // The confirmation changed what the token described: nothing was changed by the end.
        expect((JSON.parse(res[1]?.text ?? '{}') as { code?: string }).code).toBe(
          'SCHEDULE_IMPACT_CHANGED',
        );
        expect(await coverageRow(c.id)).toMatchObject({
          status: 'CONFIRMED',
          publishedStatus: 'CONFIRMED',
        });
      } else {
        // The end cancelled the draft coverage first; the publication, reviewed before the end,
        // is refused as stale (Batch 3.6, G7) and publishes nothing.
        expect(res.map((r) => r.status)).toEqual([200, 409]);
        s.problem(res[1] as request.Response, 409, 'PUBLICATION_PREVIEW_STALE');
        expect((await requirementRow(q.id)).publishedRevision).toBeNull();
        // Reviewed again, it publishes the request only.
        await published(owner, w.program, date);
        expect(await coverageRow(c.id)).toMatchObject({
          status: 'CANCELLED',
          publishedStatus: null,
        });
        expect(await projection(o.id)).toEqual({
          holder: [],
          substitutes: [],
          uncovered: ['08:30-15:30'],
        });
      }
    }
  }, 120_000);

  it('P34B-9: REASSIGN_COVERAGE moves confirmed coverage to another eligible assignment, confirmed only when nothing warns', async () => {
    const w = await world();
    const other = await s.person(owner);
    const oe = await s.engagement(owner, other, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const target = (
      await s.assignment(owner, oe.id, {
        positionId: teacher,
        programId: w.program,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, { releaseState: 'RELEASED' });
    const c = await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    await published(admin, w.program, date);
    const endDate = d(1);
    const token = s.problem(
      await endAssignment(admin, w.subAssignment, {
        version: await assignmentVersion(app, w.subAssignment),
        endDate,
      }),
      409,
      'SCHEDULE_IMPACT',
    ).scheduleImpact?.impactToken as string;
    s.ok(
      await endAssignment(
        admin,
        w.subAssignment,
        {
          version: await assignmentVersion(app, w.subAssignment),
          endDate,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            providedCoverage: { action: 'REASSIGN_COVERAGE', toAssignmentId: target },
          },
        },
        randomUUID(),
      ),
      200,
    );
    expect(await coverageRow(c.id)).toMatchObject({
      status: 'RELEASED',
      publishedStatus: 'RELEASED',
    });
    const replacement = await prisma.coverageAssignment.findFirstOrThrow({
      where: { requirementId: q.id, substituteAssignmentId: target },
    });
    expect(replacement).toMatchObject({
      status: 'CONFIRMED',
      publishedStatus: 'CONFIRMED',
      payArrangement: 'SEPARATELY_PAID',
    });
    expect(replacement.eligibilitySnapshot).not.toBeNull();
    expect(await projection(o.id)).toEqual({
      holder: [],
      substitutes: [`${other}:08:30-15:30`],
      uncovered: [],
    });
  });

  it('SA72 / SA75: H2 uncovered parts REASSIGN to a target; a transfer supersedes coverage instead of carrying it', async () => {
    const w = await world();
    const t = await s.person(owner);
    const te = await s.engagement(owner, t, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const target = (
      await s.assignment(owner, te.id, {
        positionId: teacher,
        programId: w.program,
        startDate: d(-30),
      })
    ).id;
    const { o, date } = await publishedDuty(w);
    const q = await request(admin, o.id, {
      releaseState: 'RELEASED',
      localStartTime: '10:00',
      localEndTime: '12:00',
    });
    await cover(admin, q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '10:00',
      localEndTime: '12:00',
    });
    await published(admin, w.program, date);
    const endDate = d(1);
    const token = s.problem(
      await endAssignment(admin, w.holderAssignment, {
        version: await assignmentVersion(app, w.holderAssignment),
        endDate,
      }),
      409,
      'SCHEDULE_IMPACT',
    ).scheduleImpact?.impactToken as string;
    s.ok(
      await endAssignment(
        admin,
        w.holderAssignment,
        {
          version: await assignmentVersion(app, w.holderAssignment),
          endDate,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            partlyCovered: {
              covered: 'ATTRIBUTE_TO_SUBSTITUTE',
              uncovered: { action: 'REASSIGN', toAssignmentId: target },
            },
          },
        },
        randomUUID(),
      ),
      200,
    );
    const successors = await prisma.shiftOccurrence.findMany({
      where: { succeedsOccurrenceId: o.id },
      orderBy: { startAt: 'asc' },
    });
    expect(successors.map((x) => `${x.assignmentId === target ? 'T' : 'S'}`)).toEqual([
      'T',
      'S',
      'T',
    ]);
    expect(successors.map((x) => x.origin)).toEqual(['SUCCESSION', 'SUCCESSION', 'SUCCESSION']);
    expect(date).toBeTruthy();

    // A transfer: future duties move with the assignment; their coverage is superseded (R4.5).
    const w2 = await world();
    const { o: o2 } = await publishedDuty(w2);
    const q2 = await request(admin, o2.id, { releaseState: 'RELEASED' });
    const c2 = await cover(admin, q2.id, {
      substituteAssignmentId: w2.subAssignment,
      localStartTime: '08:30',
      localEndTime: '09:30',
    });
    await published(admin, w2.program, o2.localDate);
    const newProgram = await s.program(owner, `Synthetic New ${s.letters()}`);
    const transfer = (body: Record<string, unknown>, key?: string) =>
      s.call(
        admin,
        'patch',
        `/assignments/${w2.holderAssignment}`,
        { programId: newProgram, reason: 'Transfer (synthetic)', ...body },
        key,
      );
    const tok = s.problem(
      await transfer({ version: await assignmentVersion(app, w2.holderAssignment) }),
      409,
      'SCHEDULE_IMPACT',
    ).scheduleImpact?.impactToken as string;
    s.ok(
      await transfer(
        {
          version: await assignmentVersion(app, w2.holderAssignment),
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: tok,
            transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
          },
        },
        randomUUID(),
      ),
      200,
    );
    expect(await coverageRow(c2.id)).toMatchObject({
      status: 'SUPERSEDED',
      publishedStatus: 'SUPERSEDED',
      successorOccurrenceId: null,
    });
    expect((await requirementRow(q2.id)).releaseState).toBe('SUPERSEDED');
  });

  it('board: state filters and pagination; the preview lists coverage items in their duty unit', async () => {
    const w = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date, '08:00', '09:00');
    const b = await duty(w.holderAssignment, date, '10:00', '11:00');
    await published(admin, w.program, date);
    const qa = await request(admin, a.id, { releaseState: 'RELEASED' });
    await request(admin, b.id);
    await cover(admin, qa.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:00',
      localEndTime: '09:00',
    });
    const board = async (state?: string, extra = '') =>
      coverageBoardResponseSchema.parse(
        s.ok(
          await s.call(
            admin,
            'get',
            `/schedules/coverage?programId=${w.program}&from=${date}&to=${date}${state ? `&state=${state}` : ''}${extra}`,
          ),
          200,
        ).body,
      );
    expect((await board()).items).toHaveLength(2);
    expect((await board('EXPLORING')).items.map((i) => i.occurrenceId)).toEqual([b.id]);
    expect((await board('OPEN')).items.map((i) => i.occurrenceId)).toEqual([a.id]);
    const first = await board(undefined, '&limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await board(undefined, `&limit=1&cursor=${first.nextCursor}`);
    expect(second.items.map((i) => i.id)).not.toEqual(first.items.map((i) => i.id));
    const pre = publicationPreviewSchema.parse(
      s.ok(
        await s.call(
          admin,
          'get',
          `/schedules/publications/preview?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    expect(pre.added.map((i) => i.subjectType).sort()).toEqual([
      'COVERAGE',
      'COVERAGE_REQUIREMENT',
    ]);
    expect(new Set(pre.added.map((i) => i.unit))).toEqual(new Set([`occurrence:${a.id}`]));
    // A supervisor-like reader without schedules.manage sees nothing that is not published.
    const reader = await customRole(
      app,
      'Schedule Reader',
      ['schedules.read', 'workforce.read'],
      ['PROGRAM'],
    );
    const user = await createTestUser(app, { displayName: 'Synthetic Reader' });
    await grantRole(app, user.id, { id: reader }, 'PROGRAM', { scopeId: w.program });
    const r: Actor = { user, session: await signIn(app, user) };
    const seen = coverageBoardResponseSchema.parse(
      s.ok(
        await s.call(
          r,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    expect(seen.items).toEqual([]);
    await published(admin, w.program, date);
    const after = coverageBoardResponseSchema.parse(
      s.ok(
        await s.call(
          r,
          'get',
          `/schedules/coverage?programId=${w.program}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({
      releaseState: 'RELEASED',
      reasonCategory: null,
      pending: false,
      fill: 'COVERED',
    });
  });

  // -------------------------------------------------------------------------
  // After activation (R11.4): blocking requirements refuse, advisory ones warn
  // -------------------------------------------------------------------------

  describe('after eligibility enforcement is activated', () => {
    let typeId: string;

    beforeAll(async () => {
      typeId = (
        s.ok(
          await s.call(owner, 'post', '/organization/qualification-types', {
            name: `Synthetic VSC ${s.letters()}`,
            requiresExpiry: false,
          }),
          201,
        ).body as { id: string }
      ).id;
      const state = s.ok(await s.call(owner, 'get', '/organization/scheduling-eligibility'), 200)
        .body as { pendingCounts: object };
      s.ok(
        await s.call(owner, 'post', '/organization/scheduling-eligibility/activate', {
          reason: 'Synthetic activation',
          confirmation: 'ENFORCE ELIGIBILITY',
          expectedBlockedDuties: state.pendingCounts,
        }),
        200,
      );
    });

    const requirementFor = async (program: string, enforcement: 'BLOCKING' | 'ADVISORY') =>
      s.ok(
        await s.call(owner, 'post', '/organization/eligibility-requirements', {
          qualificationTypeId: typeId,
          programId: program,
          startDate: d(-60),
          enforcement,
        }),
        201,
      );

    const qualify = async (person: string) => {
      const q = s.ok(
        await s.call(admin, 'post', `/people/${person}/qualifications`, {
          qualificationTypeId: typeId,
        }),
        201,
      ).body as { id: string; version: number };
      s.ok(
        await s.call(owner, 'post', `/qualifications/${q.id}/verifications`, {
          qualificationVersion: q.version,
          decision: 'VERIFIED',
          method: 'ORIGINAL_SIGHTED',
        }),
        201,
      );
      return q;
    };

    it('SA40 / SA68: an unmet BLOCKING requirement refuses coverage (no override) and blocks publication of a later lapse', async () => {
      const w = await world();
      await qualify(w.holder);
      const { o, date } = await publishedDuty(w);
      await requirementFor(w.program, 'BLOCKING');
      const q = await request(admin, o.id, { releaseState: 'RELEASED' });
      const body = {
        substituteAssignmentId: w.subAssignment,
        localStartTime: '08:30',
        localEndTime: '15:30',
      };
      const refused = s.problem(await coverCall(owner, q.id, body), 422, 'NOT_ELIGIBLE');
      expect(refused.coverageRefusals).toEqual(['SAFEGUARDING_REQUIREMENT_UNMET']);
      expect(refused.eligibilityFindings?.[0]).toMatchObject({
        enforcement: 'BLOCKING',
        outcome: 'UNMET',
      });
      // Acknowledging cannot override a blocking requirement.
      s.problem(
        await coverCall(owner, q.id, {
          ...body,
          acknowledgeWarnings: ['ELIGIBILITY_ADVISORY_UNMET'],
          eligibilityAcknowledgementReason: ACK,
        }),
        422,
        'NOT_ELIGIBLE',
      );
      const sq = await qualify(w.sub);
      const c = await cover(owner, q.id, body);
      // The qualification is revoked before publication: the stale drafting decision is not reused.
      s.ok(
        await s.call(owner, 'post', `/qualifications/${sq.id}/verifications`, {
          qualificationVersion: sq.version,
          decision: 'REVOKED',
          method: 'ORIGINAL_SIGHTED',
          note: 'Synthetic revocation',
        }),
        201,
      );
      const blocked = s.problem(await publish(admin, w.program, date), 422, 'PUBLICATION_BLOCKED');
      expect(blocked.publicationProblems).toContainEqual(
        expect.objectContaining({
          code: 'SAFEGUARDING_REQUIREMENT_UNMET',
          subjectType: 'COVERAGE',
          subjectId: c.id,
        }),
      );
      expect((await coverageRow(c.id)).status).toBe('DRAFT');
    });

    it('SA69: an ADVISORY requirement warns; the snapshot records the requirement, enforcement and acknowledgement', async () => {
      const w = await world();
      await qualify(w.holder);
      const { o, date } = await publishedDuty(w);
      await requirementFor(w.program, 'ADVISORY');
      const q = await request(admin, o.id, { releaseState: 'RELEASED' });
      const body = {
        substituteAssignmentId: w.subAssignment,
        localStartTime: '08:30',
        localEndTime: '15:30',
      };
      expect(
        s.problem(await coverCall(admin, q.id, body), 409, 'WARNINGS_UNACKNOWLEDGED')
          .coverageWarnings,
      ).toEqual(['ELIGIBILITY_ADVISORY_UNMET']);
      const c = await cover(admin, q.id, {
        ...body,
        acknowledgeWarnings: ['ELIGIBILITY_ADVISORY_UNMET'],
        eligibilityAcknowledgementReason: ACK,
      });
      await published(admin, w.program, date, {
        acknowledgeWarnings: ['ELIGIBILITY_ADVISORY_UNMET'],
        eligibilityAcknowledgementReason: ACK,
      });
      const snap = (await coverageRow(c.id)).eligibilitySnapshot as {
        enforcement: string;
        requirements: { enforcement: string; state: string }[];
        acknowledged: string[];
      };
      expect(snap.enforcement).toBe('ACTIVE');
      expect(snap.requirements).toContainEqual(
        expect.objectContaining({ enforcement: 'ADVISORY', state: 'MISSING' }),
      );
      expect(snap.acknowledged).toEqual(['ELIGIBILITY_ADVISORY_UNMET']);
      const item = await prisma.schedulePublicationItem.findFirstOrThrow({
        where: { subjectType: 'COVERAGE', subjectId: c.id },
      });
      expect(item.eligibilitySnapshot).toEqual(snap);
    });

    it('SA42 Scenario F: a one-off duty for a coverer follows eligibility and publication rules, origin ONE_OFF', async () => {
      const w = await world();
      await requirementFor(w.program, 'BLOCKING');
      const date = nextDay();
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: w.subAssignment,
          localDate: date,
          localStartTime: '09:00',
          localEndTime: '12:00',
          reason: 'Cover a guest session (synthetic)',
        }),
        422,
        'NOT_ELIGIBLE',
      );
      await qualify(w.sub);
      const one = await s.duty(owner, {
        assignmentId: w.subAssignment,
        localDate: date,
        localStartTime: '09:00',
        localEndTime: '12:00',
        reason: 'Cover a guest session (synthetic)',
      });
      expect(one.origin).toBe('ONE_OFF');
      await published(admin, w.program, date);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'schedule.occurrence.created', subjectId: one.id },
        }),
      ).toBeGreaterThanOrEqual(1);
    });
  });
});
