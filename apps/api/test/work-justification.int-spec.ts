import type { INestApplication } from '@nestjs/common';
import { engagementSchema, problemDetailsSchema } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Batch 2.4 review correction: a justification recorded earlier (`concurrent_justification`,
 * `duplicate_justification`) is never a standing approval. Every correction that changes a
 * matching field re-evaluates the overlap and, if any same-kind overlap or exact duplicate
 * remains, needs a fresh justification in that request. Legitimate overlaps stay allowed (P15).
 */
describe('duplicate re-confirmation on corrections (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let admin: Actor;
  let hr: Actor;
  let school: string;
  let weekend: string;
  let teacher: string;
  let site: string;
  const today = torontoToday();
  const past = addDays(today, -90);
  const d = (n: number) => addDays(past, n);

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    hr = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'assignments.manage'],
      'Synthetic HR Officer',
    );
    school = await w.program(owner, `Synthetic School ${w.letters()}`);
    weekend = await w.program(owner, `Synthetic Weekend ${w.letters()}`);
    teacher = await w.position(owner, `Teacher ${w.letters()}`);
    site = await w.location(owner, `Synthetic Site ${w.letters()}`);
  });

  afterAll(async () => {
    await app.close();
  });

  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);

  const candidateIds = (body: { candidates?: unknown[] }) =>
    (body.candidates as { id: string }[]).map((c) => c.id).sort();

  const audits = (subjectId: string, action: string) =>
    prisma.auditEvent.findMany({ where: { subjectId, action }, orderBy: { occurredAt: 'asc' } });

  /** Person with A [d0, d10], B [d5, d15] (justified overlap with A), C [d30, d40]. */
  async function justifiedEngagements() {
    const person = await w.person(owner);
    const a = await w.engagement(admin, person, {
      kind: 'EMPLOYMENT',
      startDate: d(0),
      endDate: d(10),
    });
    const b = await w.engagement(admin, person, {
      kind: 'EMPLOYMENT',
      startDate: d(5),
      endDate: d(15),
      concurrentJustification: 'Two contracts during a handover (synthetic)',
    });
    const c = await w.engagement(admin, person, {
      kind: 'EMPLOYMENT',
      startDate: d(30),
      endDate: d(40),
    });
    const stored = await prisma.engagement.findUniqueOrThrow({ where: { id: b.id } });
    expect(stored.concurrentJustification).not.toBeNull();
    return { person, a, b, c };
  }

  /** a1 teacher/school, a2 teacher/school (justified duplicate of a1), a3 teacher/weekend. */
  async function justifiedAssignments() {
    const person = await w.person(owner);
    const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: d(0) });
    const a1 = await w.assignment(admin, e.id, {
      positionId: teacher,
      programId: school,
      startDate: d(0),
      endDate: d(20),
    });
    const a2 = await w.assignment(admin, e.id, {
      positionId: teacher,
      programId: school,
      startDate: d(10),
      endDate: d(30),
      duplicateJustification: 'Two classes (synthetic)',
    });
    const a3 = await w.assignment(admin, e.id, {
      positionId: teacher,
      programId: weekend,
      startDate: d(0),
    });
    const stored = await prisma.assignment.findUniqueOrThrow({ where: { id: a2.id } });
    expect(stored.duplicateJustification).not.toBeNull();
    return { person, e, a1, a2, a3 };
  }

  // -------------------------------------------------------------------------
  describe('engagements', () => {
    it('an engagement with a stored justification cannot silently acquire a new overlap', async () => {
      const { b, a, c } = await justifiedEngagements();
      // Extending B now also overlaps C, which was never confirmed.
      const refused = w.problem(
        await w.call(admin, 'patch', `/engagements/${b.id}`, {
          version: 1,
          endDate: d(35),
          reason: 'Extended',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      expect(refused).toMatchObject({ subject: 'engagement', hiddenCandidates: false });
      expect(candidateIds(refused)).toEqual([a.id, c.id].sort());
      const unchanged = await prisma.engagement.findUniqueOrThrow({ where: { id: b.id } });
      expect(unchanged.version).toBe(1);
      expect(unchanged.endDate?.toISOString().slice(0, 10)).toBe(d(15));

      // A fresh justification confirms the new situation; it is audited with the candidates.
      const ok = engagementSchema.parse(
        w.ok(
          await w.call(admin, 'patch', `/engagements/${b.id}`, {
            version: 1,
            endDate: d(35),
            reason: 'Extended',
            concurrentJustification: 'Covering both contracts until the transfer (synthetic)',
          }),
          200,
        ).body,
      );
      expect(ok).toMatchObject({ endDate: d(35), version: 2 });
      const confirmed = await audits(b.id, 'workforce.engagement.concurrent_confirmed');
      expect(confirmed).toHaveLength(2); // the create, then this correction
      const details = confirmed[1]?.details as { candidates: string[]; confirmedBy: string };
      expect([...details.candidates].sort()).toEqual([a.id, c.id].sort());
      expect(details.confirmedBy).toBe('correction');
      const corrected = await audits(b.id, 'workforce.engagement.corrected');
      expect(corrected[0]?.details).toMatchObject({ concurrentConfirmed: true });
    });

    it('any date correction that still overlaps needs a fresh justification (safe default)', async () => {
      const { b } = await justifiedEngagements();
      // Shortening B keeps it overlapping A: the earlier justification is not reused.
      w.problem(
        await w.call(admin, 'patch', `/engagements/${b.id}`, {
          version: 1,
          endDate: d(12),
          reason: 'Shortened',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      w.ok(
        await w.call(admin, 'patch', `/engagements/${b.id}`, {
          version: 1,
          endDate: d(12),
          reason: 'Shortened',
          concurrentJustification: 'Still overlapping during the handover (synthetic)',
        }),
        200,
      );
    });

    it('corrections without a new duplicate situation are handled normally', async () => {
      const { b } = await justifiedEngagements();
      // A non-date field: no re-evaluation, no justification.
      const category = engagementSchema.parse(
        w.ok(
          await w.call(admin, 'patch', `/engagements/${b.id}`, {
            version: 1,
            employmentCategory: 'PART_TIME',
            reason: 'Category',
          }),
          200,
        ).body,
      );
      expect(category.employmentCategory).toBe('PART_TIME');
      // Moving B clear of every other engagement: no overlap, no justification needed.
      const moved = engagementSchema.parse(
        w.ok(
          await w.call(admin, 'patch', `/engagements/${b.id}`, {
            version: 2,
            startDate: d(18),
            endDate: d(25),
            reason: 'Dates corrected',
          }),
          200,
        ).body,
      );
      expect(moved).toMatchObject({ startDate: d(18), endDate: d(25), version: 3 });
      // A justification sent without any overlap is ignored (not stored, not audited).
      w.ok(
        await w.call(admin, 'patch', `/engagements/${b.id}`, {
          version: 3,
          endDate: d(26),
          reason: 'Dates corrected',
          concurrentJustification: 'Not needed (synthetic)',
        }),
        200,
      );
      expect(await audits(b.id, 'workforce.engagement.concurrent_confirmed')).toHaveLength(1);
      // Ending through /end can only shorten, so it never creates an overlap.
      w.ok(
        await w.call(admin, 'post', `/engagements/${b.id}/end`, {
          version: 4,
          endDate: d(24),
          endReasonCategory: 'COMPLETED',
          reason: 'Done',
        }),
        200,
      );
    });

    it('a blank justification is refused', async () => {
      const { b } = await justifiedEngagements();
      w.problem(
        await w.call(admin, 'patch', `/engagements/${b.id}`, {
          version: 1,
          endDate: d(35),
          reason: 'Extended',
          concurrentJustification: '   ',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('different-kind overlaps remain allowed without any justification', async () => {
      const person = await w.person(owner);
      await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: d(0) });
      const vol = await w.engagement(admin, person, {
        kind: 'VOLUNTEER',
        startDate: d(40),
        endDate: d(50),
      });
      const temp = await w.engagement(admin, person, {
        kind: 'TEMPORARY_PAID',
        startDate: d(60),
        endDate: d(70),
      });
      w.ok(
        await w.call(admin, 'patch', `/engagements/${vol.id}`, {
          version: 1,
          startDate: d(1),
          endDate: null,
          reason: 'Volunteering throughout',
        }),
        200,
      );
      w.ok(
        await w.call(admin, 'patch', `/engagements/${temp.id}`, {
          version: 1,
          startDate: d(2),
          reason: 'Temporary work alongside employment',
        }),
        200,
      );
      expect(await audits(vol.id, 'workforce.engagement.concurrent_confirmed')).toHaveLength(0);
    });

    it('discloses nothing about other Persons or protected data', async () => {
      const { person, b, a, c } = await justifiedEngagements();
      // Another adult and a minor with overlapping same-kind engagements.
      const other = await w.person(owner);
      const otherE = await w.engagement(owner, other, { kind: 'EMPLOYMENT', startDate: d(0) });
      const minor = await w.person(owner, 'KNOWN_MINOR');
      const minorE = await w.engagement(owner, minor, { kind: 'EMPLOYMENT', startDate: d(0) });
      const res = await w.call(admin, 'patch', `/engagements/${b.id}`, {
        version: 1,
        endDate: d(35),
        reason: 'Extended',
      });
      const body = w.problem(res, 409, 'POSSIBLE_DUPLICATE');
      expect(Object.keys(body).sort()).toEqual(
        [
          'candidates',
          'code',
          'correlationId',
          'detail',
          'hiddenCandidates',
          'instance',
          'status',
          'subject',
          'title',
          'type',
        ].sort(),
      );
      expect(candidateIds(body)).toEqual([a.id, c.id].sort());
      for (const candidate of body.candidates as Record<string, unknown>[]) {
        expect(Object.keys(candidate).sort()).toEqual(
          ['endDate', 'id', 'identical', 'kind', 'phase', 'startDate'].sort(),
        );
      }
      for (const foreign of [other, otherE.id, minor, minorE.id]) {
        expect(res.text).not.toContain(foreign);
      }
      expect(res.text).not.toContain('handover'); // the stored justification text
      // Nor is the justification returned by reads.
      const read = w.ok(await w.call(admin, 'get', `/engagements/${b.id}`), 200);
      expect(read.text).not.toContain('handover');
      expect(read.text).not.toContain('Justification');
      // A Person the caller may not see stays 404 for corrections, justified or not.
      w.problem(
        await w.call(admin, 'patch', `/engagements/${minorE.id}`, {
          version: 1,
          endDate: d(35),
          reason: 'x',
          concurrentJustification: 'Probe (synthetic)',
        }),
        404,
        'NOT_FOUND',
      );
      expect(person).not.toBe(other);
    });
  });

  // -------------------------------------------------------------------------
  describe('assignments', () => {
    it('an assignment with a stored justification cannot silently become a different duplicate', async () => {
      const { a2, a3 } = await justifiedAssignments();
      // Transferring a2 to the weekend program makes it an exact duplicate of a3 instead.
      const refused = w.problem(
        await w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          programId: weekend,
          reason: 'Transfer',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      expect(refused).toMatchObject({ subject: 'assignment', hiddenCandidates: false });
      expect(candidateIds(refused)).toEqual([a3.id]);
      expect((await prisma.assignment.findUniqueOrThrow({ where: { id: a2.id } })).programId).toBe(
        school,
      );
      w.ok(
        await w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          programId: weekend,
          reason: 'Transfer',
          duplicateJustification: 'Two weekend classes (synthetic)',
        }),
        200,
      );
      const confirmed = await audits(a2.id, 'workforce.assignment.duplicate_confirmed');
      expect(confirmed).toHaveLength(2);
      expect(confirmed[1]?.details).toMatchObject({
        candidates: [a3.id],
        confirmedBy: 'correction',
      });
      const transferred = await audits(a2.id, 'workforce.assignment.transferred');
      expect(transferred[0]?.details).toMatchObject({ duplicateConfirmed: true });
    });

    it('a kind or date change that keeps a duplicate needs a fresh justification', async () => {
      const { a2 } = await justifiedAssignments();
      w.problem(
        await w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          endDate: d(40),
          reason: 'Extended',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      // Changing the kind removes the exact match: allowed without a justification.
      w.ok(
        await w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          kind: 'SUPPLY_POOL',
          reason: 'Supply cover',
        }),
        200,
      );
    });

    it('corrections without a new duplicate situation are handled normally', async () => {
      const { a2 } = await justifiedAssignments();
      // The work location is not a matching field.
      w.ok(
        await w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          workLocationId: site,
          reason: 'Location',
        }),
        200,
      );
      // Moving it clear of a1 removes the duplicate.
      w.ok(
        await w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 2,
          startDate: d(25),
          endDate: d(35),
          reason: 'Dates corrected',
        }),
        200,
      );
      expect(await audits(a2.id, 'workforce.assignment.duplicate_confirmed')).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('concurrency', () => {
    it('two corrections of one justified engagement at the same version: exactly one wins', async () => {
      const { b } = await justifiedEngagements();
      const body = {
        version: 1,
        endDate: d(35),
        reason: 'Race',
        concurrentJustification: 'Race (synthetic)',
      };
      const results = await Promise.all([
        w.call(admin, 'patch', `/engagements/${b.id}`, body),
        w.call(hr, 'patch', `/engagements/${b.id}`, { ...body, endDate: d(36) }),
      ]);
      expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
      expect((await prisma.engagement.findUniqueOrThrow({ where: { id: b.id } })).version).toBe(2);
    });

    it('two corrections that only overlap together: the second must be confirmed', async () => {
      for (let i = 0; i < 3; i += 1) {
        const person = await w.person(owner);
        const x = await w.engagement(admin, person, {
          kind: 'EMPLOYMENT',
          startDate: d(0),
          endDate: d(10),
        });
        const y = await w.engagement(admin, person, {
          kind: 'EMPLOYMENT',
          startDate: d(30),
          endDate: d(40),
        });
        // Each alone overlaps nothing; together they would. The Person lock serializes them.
        const results = await Promise.all([
          w.call(admin, 'patch', `/engagements/${x.id}`, {
            version: 1,
            endDate: d(20),
            reason: 'Race',
          }),
          w.call(hr, 'patch', `/engagements/${y.id}`, {
            version: 1,
            startDate: d(15),
            reason: 'Race',
          }),
        ]);
        expect(results.map(codeOf).sort()).toEqual(['200', 'POSSIBLE_DUPLICATE']);
        const rows = await prisma.engagement.findMany({ where: { personId: person } });
        expect(rows.map((r) => r.version).sort()).toEqual([1, 2]);
      }
    });

    it('two corrections of one justified assignment at the same version: exactly one wins', async () => {
      const { a2 } = await justifiedAssignments();
      const results = await Promise.all([
        w.call(admin, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          endDate: d(28),
          reason: 'Race',
          duplicateJustification: 'Race (synthetic)',
        }),
        w.call(hr, 'patch', `/assignments/${a2.id}`, {
          version: 1,
          workLocationId: site,
          reason: 'Race',
        }),
      ]);
      expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
      expect((await prisma.assignment.findUniqueOrThrow({ where: { id: a2.id } })).version).toBe(2);
    });
  });
});

/**
 * The reference deactivation guards compare end dates with "today". The API takes today from its
 * clock inside the transaction; the database guard uses `organization_today()`, i.e. the
 * transaction start (`now()`). Across Toronto midnight the API can already be on the next day
 * while the database is not. The database then refuses (nothing is committed); the API must
 * answer `409 CONFLICT`, never `500`, and never deactivate a record still in use.
 */
describe('deactivation guards across the Toronto day boundary (PostgreSQL)', () => {
  let app: INestApplication;
  const today = torontoToday();

  beforeAll(async () => {
    // The API's clock is a day ahead of the database: the "API after midnight" side.
    const clock = new ManualClock(new Date(`${addDays(today, 1)}T17:00:00Z`));
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('a guard refusal at the day boundary is a 409 and changes nothing', async () => {
    const w = workClient(app);
    const prisma = app.get(PrismaService);
    const owner = await actorWith(app, ['OWNER']);
    const program = await w.program(owner);
    const position = await w.position(owner);
    const location = await w.location(owner);
    const person = await w.person(owner);
    const start = addDays(today, -10);
    // Ends "today" by the database's date; already ended by the API's date.
    const e = await w.engagement(owner, person, {
      kind: 'EMPLOYMENT',
      startDate: start,
      endDate: today,
    });
    await w.assignment(owner, e.id, {
      positionId: position,
      programId: program,
      workLocationId: location,
      startDate: start,
      endDate: today,
    });
    const attempts: [string, string][] = [
      [`/organization/programs/${program}/deactivate`, 'The program'],
      [`/organization/positions/${position}/deactivate`, 'The position'],
      [`/organization/work-locations/${location}/deactivate`, 'The work location'],
      [`/people/${person}/deactivate`, 'The person'],
    ];
    for (const [path, label] of attempts) {
      const body = w.problem(
        await w.call(owner, 'post', path, { version: 1, reason: 'Closing' }),
        409,
        'CONFLICT',
      );
      expect(body.detail).toContain(label);
      expect(body.detail).toContain('Try again');
    }
    expect((await prisma.program.findUniqueOrThrow({ where: { id: program } })).status).toBe(
      'ACTIVE',
    );
    expect((await prisma.position.findUniqueOrThrow({ where: { id: position } })).status).toBe(
      'ACTIVE',
    );
    expect((await prisma.workLocation.findUniqueOrThrow({ where: { id: location } })).status).toBe(
      'ACTIVE',
    );
    expect((await prisma.person.findUniqueOrThrow({ where: { id: person } })).status).toBe(
      'ACTIVE',
    );
  });
});
