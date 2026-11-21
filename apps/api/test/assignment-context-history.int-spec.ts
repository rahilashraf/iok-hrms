import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { type AttendancePolicyRules, problemDetailsSchema } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendancePolicyService } from '../src/attendance/attendance-policy.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient } from './support/link.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.1A: historical assignment context (Owner decisions H1–H3) and the S4
 * authorization correction, against the real API and PostgreSQL 17 in a scratch database.
 * Synthetic data only.
 *
 * The clock starts at 2027-03-10 12:00 Toronto (17:00Z) and only moves when a test moves it;
 * every context transition is recorded at the clock's instant.
 */
describe('assignment context history (PostgreSQL)', () => {
  const START = Date.UTC(2027, 2, 10, 17, 0, 0);
  const clock = new ManualClock(START);
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let service: AttendancePolicyService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let orgReader: Actor;
  let readerA: Actor;
  let readerB: Actor;
  let readerAB: Actor;
  let employee: Actor;
  let employeePerson: string;
  const programs = { a: '', b: '' };
  const positions = { teacher: '', imam: '' };
  const policies = { org: '', progA: '', progB: '', posImam: '', asg: '' };

  const TODAY = '2027-03-10';
  const d = (n: number) => addDays(TODAY, n);
  const call = (actor: Actor) => w.call.bind(null, actor);
  const problem = (res: request.Response, status: number, code?: string) => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    if (code) expect(p.code).toBe(code);
    return p;
  };
  const resolve = (actor: Actor, assignmentId: string, date: string) =>
    call(actor)('get', `/attendance/policy-resolution?assignmentId=${assignmentId}&date=${date}`);

  const rules: AttendancePolicyRules = {
    recordingMethods: ['MANUAL'],
    kioskActions: [],
    rounding: 'NONE',
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };

  async function policy(name: string): Promise<string> {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `${name} ${w.letters()}`,
        reason: 'Synthetic',
        revision: { mode: 'NONE', rules, effectiveFrom: d(1) },
      },
      randomUUID(),
    );
    expect(res.status, res.text.slice(0, 300)).toBe(201);
    return (res.body as { id: string }).id;
  }

  async function bindRaw(policyId: string, level: string, targetId: string, from = d(1)) {
    // Fixture only: tests move the clock past the bindings' start (the API accepts prospective
    // dates only, P4-D34), so later bindings are written directly.
    await prisma.$executeRaw`
      INSERT INTO attendance_policy_bindings (id, binding_key, policy_id, level, target_id,
        effective_from, reason, created_by_id)
      VALUES (gen_random_uuid(), gen_random_uuid(), ${policyId}::uuid,
              ${level}::attendance_binding_level, ${targetId}::uuid, ${from}::date, 'Synthetic',
              ${owner.user.id}::uuid)`;
  }

  async function worker(programId = programs.a, positionId = positions.teacher, person?: string) {
    const p = person ?? (await w.person(owner));
    const e = await w.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-100) });
    const a = await w.assignment(owner, e.id, { positionId, programId, startDate: d(-100) });
    return { person: p, assignment: a };
  }

  async function history(assignmentId: string) {
    return prisma.$queryRaw<
      {
        position_id: string | null;
        program_id: string | null;
        valid_from: Date | null;
        valid_to: Date | null;
        reliable: boolean;
        provenance: string;
        source_revision_id: string | null;
      }[]
    >`SELECT position_id, program_id, valid_from, valid_to, reliable, provenance, source_revision_id
      FROM assignment_context_history WHERE assignment_id = ${assignmentId}::uuid
      ORDER BY valid_from NULLS FIRST`;
  }

  async function patch(id: string, body: Record<string, unknown>) {
    const current = await prisma.assignment.findUniqueOrThrow({ where: { id } });
    return call(owner)('patch', `/assignments/${id}`, {
      version: current.version,
      reason: 'Synthetic change',
      ...body,
    });
  }

  /** Move the clock and sign every actor in again (sessions expire across large jumps). */
  async function at(ms: number) {
    clock.advance(ms - clock.now().getTime());
    const again = async (a: Actor): Promise<Actor> => ({
      ...a,
      session: await signIn(app, a.user),
    });
    owner = await again(owner);
    orgReader = await again(orgReader);
    readerA = await again(readerA);
    readerB = await again(readerB);
    readerAB = await again(readerAB);
    employee = await again(employee);
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('actxhist');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    service = app.get(AttendancePolicyService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    programs.a = await w.program(owner, `Program A ${w.letters()}`);
    programs.b = await w.program(owner, `Program B ${w.letters()}`);
    positions.teacher = await w.position(owner, `Teacher ${w.letters()}`);
    positions.imam = await w.position(owner, `Imam ${w.letters()}`);
    const orgId = (await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM organizations`)[0]!.id;
    policies.org = await policy('Org');
    policies.progA = await policy('Program A');
    policies.progB = await policy('Program B');
    policies.posImam = await policy('Imam');
    policies.asg = await policy('Assignment');
    await bindRaw(policies.org, 'ORGANIZATION', orgId);
    await bindRaw(policies.progA, 'PROGRAM', programs.a);
    await bindRaw(policies.progB, 'PROGRAM', programs.b);
    await bindRaw(policies.posImam, 'POSITION', positions.imam);

    const readRole = await customRole(
      app,
      'Program attendance reader',
      ['attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    readerA = await scopedActor(app, 'Reader A', readRole, 'PROGRAM', programs.a);
    readerB = await scopedActor(app, 'Reader B', readRole, 'PROGRAM', programs.b);
    readerAB = await scopedActor(app, 'Reader AB', readRole, 'PROGRAM', programs.a);
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from,
                                    valid_until, granted_at, granted_by_id)
      SELECT gen_random_uuid(), user_id, role_id, scope_type, ${programs.b}::uuid, valid_from,
             valid_until, granted_at, granted_by_id
      FROM user_role_grants WHERE user_id = ${readerAB.user.id}::uuid AND scope_type = 'PROGRAM'`;
    orgReader = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    const employeeUser = await createTestUser(app, { displayName: 'Synthetic Employee' });
    await grantRole(app, employeeUser.id, 'EMPLOYEE');
    employeePerson = await w.person(owner);
    await linkClient(app, w).link(owner, employeeUser.id, employeePerson);
    employee = { user: employeeUser, session: await signIn(app, employeeUser) };
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // ---------------------------------------------------------------------------------------------
  describe('history written with every creation and transition (H1, H3)', () => {
    it('creation records one reliable interval since creation', async () => {
      const { assignment } = await worker();
      expect(await history(assignment.id)).toEqual([
        expect.objectContaining({
          position_id: positions.teacher,
          program_id: programs.a,
          valid_from: null,
          valid_to: null,
          reliable: true,
          provenance: 'CREATED',
        }),
      ]);
    });

    it('a transfer closes the old context at the recorded instant shared with its revision; the earlier context is kept', async () => {
      const { assignment } = await worker();
      await at(START + 3_600_000);
      const res = await patch(assignment.id, { programId: programs.b });
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      const instant = new Date(START + 3_600_000);
      const rows = await history(assignment.id);
      expect(rows).toEqual([
        expect.objectContaining({ program_id: programs.a, valid_from: null, valid_to: instant }),
        expect.objectContaining({
          program_id: programs.b,
          valid_from: instant,
          valid_to: null,
          provenance: 'TRANSITION',
        }),
      ]);
      const rev = await prisma.$queryRaw<{ recorded_at: Date; change_kind: string }[]>`
        SELECT recorded_at, change_kind FROM workforce_revisions
        WHERE entity_type = 'assignment' AND entity_id = ${assignment.id}::uuid
        ORDER BY revision DESC LIMIT 1`;
      expect(rev[0]).toEqual({ recorded_at: instant, change_kind: 'transferred' });
    });

    it('a position change (H3) and a combined change are prospective transitions; other corrections add no interval', async () => {
      const { assignment } = await worker();
      await at(START + 2 * 3_600_000);
      expect((await patch(assignment.id, { positionId: positions.imam })).status).toBe(200);
      await at(START + 3 * 3_600_000);
      expect(
        (await patch(assignment.id, { positionId: positions.teacher, programId: programs.b }))
          .status,
      ).toBe(200);
      await at(START + 4 * 3_600_000);
      expect((await patch(assignment.id, { endDate: d(300) })).status).toBe(200);
      const rows = await history(assignment.id);
      expect(rows.map((r) => [r.position_id, r.program_id, r.provenance])).toEqual([
        [positions.teacher, programs.a, 'CREATED'],
        [positions.imam, programs.a, 'TRANSITION'],
        [positions.teacher, programs.b, 'TRANSITION'],
      ]);
      expect(rows[2]!.valid_from).toEqual(new Date(START + 3 * 3_600_000));
      const revisions = await prisma.$queryRaw<{ recorded_at: Date }[]>`
        SELECT recorded_at FROM workforce_revisions
        WHERE entity_type = 'assignment' AND entity_id = ${assignment.id}::uuid AND revision = 2`;
      expect(revisions[0]!.recorded_at).toEqual(new Date(START + 2 * 3_600_000));
    });

    it('a second transition at the same instant is refused cleanly (409) and changes nothing', async () => {
      const { assignment } = await worker();
      await at(START + 5 * 3_600_000);
      expect((await patch(assignment.id, { programId: programs.b })).status).toBe(200);
      const again = await patch(assignment.id, { programId: programs.a });
      problem(again, 409, 'CONFLICT');
      expect((await history(assignment.id)).length).toBe(2);
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: assignment.id } });
      expect(row.programId).toBe(programs.b);
    });

    it('race: two simultaneous context changes on one version: exactly one commits one transition; a reader under the row lock sees the old context', async () => {
      const { assignment } = await worker();
      await at(START + 7 * 3_600_000);
      const version = (await prisma.assignment.findUniqueOrThrow({ where: { id: assignment.id } }))
        .version;
      // Hold the assignment row so both requests queue behind it (deterministic barrier).
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let ready!: () => void;
      const locked = new Promise<void>((resolve) => (ready = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM assignments WHERE id = ${assignment.id}::uuid FOR UPDATE`;
          ready();
          await gate;
        },
        { timeout: 20_000 },
      );
      await locked;
      const send = (programId: string, positionId: string) =>
        call(owner)('patch', `/assignments/${assignment.id}`, {
          version,
          programId,
          positionId,
          reason: 'Synthetic race',
        });
      const racing = Promise.all([
        send(programs.b, positions.teacher),
        send(programs.a, positions.imam),
      ]);
      // While both wait, the context at this instant is still the creation context.
      expect(await service.contextAt(assignment.id, clock.now())).toMatchObject({
        kind: 'KNOWN',
        programId: programs.a,
        positionId: positions.teacher,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await holder;
      const results = await racing;
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const rows = await history(assignment.id);
      expect(rows.length).toBe(2);
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: assignment.id } });
      expect([rows[1]!.position_id, rows[1]!.program_id]).toEqual([row.positionId, row.programId]);
      expect(rows[1]!.valid_from).toEqual(new Date(START + 7 * 3_600_000));
    });

    it('review S7: an id in another letter case is the same id: no transition, no transfer', async () => {
      const { assignment } = await worker();
      await at(START + 11 * 3_600_000);
      const res = await patch(assignment.id, {
        programId: programs.a.toUpperCase(),
        positionId: positions.teacher.toUpperCase(),
        endDate: d(250),
      });
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      expect((await history(assignment.id)).length).toBe(1);
      const rev = await prisma.$queryRaw<{ change_kind: string }[]>`
        SELECT change_kind FROM workforce_revisions
        WHERE entity_type = 'assignment' AND entity_id = ${assignment.id}::uuid
        ORDER BY revision DESC LIMIT 1`;
      expect(rev[0]!.change_kind).toBe('corrected');
    });

    it('ending and cancelling keep the history unchanged', async () => {
      const { assignment } = await worker();
      const end = await call(owner)('post', `/assignments/${assignment.id}/end`, {
        version: assignment.version,
        endDate: d(10),
        endReasonCategory: 'OTHER',
        reason: 'Synthetic end',
      });
      expect(end.status, end.text.slice(0, 300)).toBe(200);
      expect((await history(assignment.id)).length).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('database integrity (direct SQL)', () => {
    let db: Awaited<ReturnType<typeof connect>>;
    beforeAll(async () => {
      db = await connect(scratch.url);
    });
    afterAll(async () => {
      await db?.end();
    });
    const refuses = async (sql: string, params: unknown[], message: RegExp) => {
      await db.query('BEGIN');
      try {
        await expect(
          (async () => {
            await db.query(sql, params);
            await db.query('COMMIT');
          })(),
        ).rejects.toThrow(message);
      } finally {
        await db.query('ROLLBACK').catch(() => undefined);
      }
    };

    it('history rows cannot be inserted, rewritten, reopened, deleted or truncated', async () => {
      const { assignment, person } = await worker();
      await refuses(
        `INSERT INTO assignment_context_history (assignment_id, person_id, position_id, program_id, reliable, provenance)
         VALUES ($1, $2, $3, $4, true, 'CREATED')`,
        [assignment.id, person, positions.teacher, programs.a],
        /written only by assignment changes/,
      );
      await refuses(
        `UPDATE assignment_context_history SET program_id = $2 WHERE assignment_id = $1`,
        [assignment.id, programs.b],
        /immutable/,
      );
      await refuses(
        `UPDATE assignment_context_history SET valid_from = now() WHERE assignment_id = $1`,
        [assignment.id],
        /immutable/,
      );
      await refuses(
        `DELETE FROM assignment_context_history WHERE assignment_id = $1`,
        [assignment.id],
        /kept permanently/,
      );
      await refuses(`TRUNCATE assignment_context_history`, [], /kept permanently/);
    });

    it('a closed interval can be neither reopened nor moved', async () => {
      const { assignment } = await worker();
      await at(START + 8 * 3_600_000);
      expect((await patch(assignment.id, { programId: programs.b })).status).toBe(200);
      await refuses(
        `UPDATE assignment_context_history SET valid_to = NULL WHERE assignment_id = $1 AND valid_to IS NOT NULL`,
        [assignment.id],
        /immutable/,
      );
      await refuses(
        `UPDATE assignment_context_history SET valid_to = valid_to - interval '1 hour'
         WHERE assignment_id = $1 AND valid_to IS NOT NULL`,
        [assignment.id],
        /immutable/,
      );
    });

    it('closing the current interval by hand is refused; even with the writer flag the broken chain is refused at commit', async () => {
      const { assignment } = await worker();
      await refuses(
        `UPDATE assignment_context_history SET valid_to = now() WHERE assignment_id = $1 AND valid_to IS NULL`,
        [assignment.id],
        /only assignment changes close the current interval/,
      );
      // Layered: a session that sets the (non-secret) writer flag still cannot commit a broken chain.
      await refuses(
        `WITH f AS (SELECT set_config('iok.assignment_context_writer', 'on', true))
         UPDATE assignment_context_history SET valid_to = now()
         WHERE assignment_id = $1 AND valid_to IS NULL AND EXISTS (SELECT 1 FROM f)`,
        [assignment.id],
        /one contiguous chain/,
      );
    });

    it('re-review RR1: a transition inside a savepoint is still checked against its revision instant', async () => {
      const { assignment, person } = await worker();
      const instant = new Date(START + 12 * 3_600_000).toISOString();
      await db.query('BEGIN');
      try {
        await db.query('SAVEPOINT s1');
        await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [instant]);
        await db.query(`UPDATE assignments SET program_id = $2 WHERE id = $1`, [
          assignment.id,
          programs.b,
        ]);
        await db.query('RELEASE SAVEPOINT s1');
        // Touch the row again in the parent so the program guard sees the parent's xmin, and
        // write the revision at a different instant.
        await db.query(`UPDATE assignments SET updated_at = now() WHERE id = $1`, [assignment.id]);
        await db.query(
          `INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                            change_kind, snapshot, subject_age_protected, recorded_at)
           VALUES (gen_random_uuid(), 'assignment', $1::uuid, $2::uuid, $3::uuid,
                   (SELECT max(revision) + 1 FROM workforce_revisions
                    WHERE entity_type = 'assignment' AND entity_id = $1::uuid),
                   'transferred', jsonb_build_object('positionId', $4::text, 'programId', $3::text),
                   false, now())`,
          [assignment.id, person, programs.b, positions.teacher],
        );
        await expect(db.query('COMMIT')).rejects.toThrow(
          /recorded with a revision at the same instant/,
        );
      } finally {
        await db.query('ROLLBACK').catch(() => undefined);
      }
      expect((await history(assignment.id)).length).toBe(1);
    });

    it('review S1: a supplied transition instant must match the revision written with it, at commit', async () => {
      const { assignment, person } = await worker();
      const instant = new Date(START + 9 * 3_600_000).toISOString();
      const change = async (revisionAt: string) => {
        await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [instant]);
        await db.query(`UPDATE assignments SET program_id = $2 WHERE id = $1`, [
          assignment.id,
          programs.b,
        ]);
        await db.query(
          `INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                            change_kind, snapshot, subject_age_protected, recorded_at)
           VALUES (gen_random_uuid(), 'assignment', $1::uuid, $2::uuid, $3::uuid,
                   (SELECT max(revision) + 1 FROM workforce_revisions
                    WHERE entity_type = 'assignment' AND entity_id = $1::uuid),
                   'transferred', jsonb_build_object('positionId', $4::text, 'programId', $3::text),
                   false, $5::timestamptz)`,
          [assignment.id, person, programs.b, positions.teacher, revisionAt],
        );
        await db.query('COMMIT');
      };
      await db.query('BEGIN');
      await expect(change(new Date(START + 10 * 3_600_000).toISOString())).rejects.toThrow(
        /recorded with a revision at the same instant/,
      );
      await db.query('ROLLBACK');
      await db.query('BEGIN');
      await change(instant);
      expect((await history(assignment.id))[1]).toEqual(
        expect.objectContaining({ provenance: 'TRANSITION', valid_from: new Date(instant) }),
      );
    });

    it('H3: a position change without its revision is refused at commit; with its revision it is recorded (DIRECT, transaction time)', async () => {
      const { assignment, person } = await worker();
      await refuses(
        `UPDATE assignments SET position_id = $2 WHERE id = $1`,
        [assignment.id, positions.imam],
        /position changes only with its revision/,
      );
      let tx!: Date;
      await db.query('BEGIN');
      try {
        await db.query(`UPDATE assignments SET position_id = $2 WHERE id = $1`, [
          assignment.id,
          positions.imam,
        ]);
        await db.query(
          `INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                            change_kind, snapshot, subject_age_protected)
           VALUES (gen_random_uuid(), 'assignment', $1::uuid, $2::uuid, $3::uuid,
                   (SELECT max(revision) + 1 FROM workforce_revisions
                    WHERE entity_type = 'assignment' AND entity_id = $1::uuid),
                   'corrected', jsonb_build_object('positionId', $4::text, 'programId', $5::text), false)`,
          [assignment.id, person, programs.a, positions.imam, programs.a],
        );
        tx = (await db.query<{ t: Date }>('SELECT transaction_timestamp() AS t')).rows[0]!.t;
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
      const rows = await history(assignment.id);
      expect(rows[1]).toEqual(
        expect.objectContaining({ position_id: positions.imam, provenance: 'DIRECT' }),
      );
      expect(Math.abs(rows[1]!.valid_from!.getTime() - tx.getTime())).toBeLessThanOrEqual(1);
    });

    it('a supplied transition instant not after the current context start is refused', async () => {
      const { assignment } = await worker();
      await at(START + 6 * 3_600_000);
      expect((await patch(assignment.id, { programId: programs.b })).status).toBe(200);
      await db.query('BEGIN');
      try {
        await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [
          new Date(START).toISOString(),
        ]);
        await expect(
          db.query(`UPDATE assignments SET program_id = $2 WHERE id = $1`, [
            assignment.id,
            programs.a,
          ]),
        ).rejects.toThrow(/later than the current context start/);
      } finally {
        await db.query('ROLLBACK');
      }
    });

    it('the invariant view reports no context violation after every operation', async () => {
      const rows = await prisma.$queryRaw<{ invariant: string }[]>`
        SELECT invariant FROM attendance_invariant_violations`;
      expect(rows).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('policy resolution by date (H2)', () => {
    it('before, on and after a transition day; a midnight transition is unambiguous; an ASSIGNMENT binding still resolves', async () => {
      const { assignment } = await worker(programs.a, positions.teacher);
      // 2027-03-12 10:00 Toronto (14:00Z): transfer to B and Imam.
      await at(Date.UTC(2027, 2, 12, 14, 0, 0));
      expect(
        (await patch(assignment.id, { programId: programs.b, positionId: positions.imam })).status,
      ).toBe(200);
      expect(await service.resolvePolicy(assignment.id, '2027-03-11')).toMatchObject({
        level: 'PROGRAM',
        targetId: programs.a,
      });
      const p = problem(
        await resolve(owner, assignment.id, '2027-03-12'),
        409,
        'POLICY_CONTEXT_UNRELIABLE',
      );
      expect(p.attendancePolicyDiagnostic?.cause).toBe('ASSIGNMENT_CONTEXT_CHANGED');
      expect(await service.resolvePolicy(assignment.id, '2027-03-13')).toMatchObject({
        level: 'POSITION',
        targetId: positions.imam,
      });
      // Exactly at local midnight (2027-03-14 00:00 Toronto, still EST: 05:00Z; DST starts at 02:00).
      await at(Date.UTC(2027, 2, 14, 5, 0, 0));
      expect((await patch(assignment.id, { positionId: positions.teacher })).status).toBe(200);
      expect(await service.resolvePolicy(assignment.id, '2027-03-13')).toMatchObject({
        targetId: positions.imam,
      });
      expect(await service.resolvePolicy(assignment.id, '2027-03-14')).toMatchObject({
        level: 'PROGRAM',
        targetId: programs.b,
      });
      await bindRaw(policies.asg, 'ASSIGNMENT', assignment.id);
      expect(await service.resolvePolicy(assignment.id, '2027-03-12')).toMatchObject({
        level: 'ASSIGNMENT',
      });
    });

    it('instant contract: contextAt returns the context at an instant, the transition instant belongs to the new context', async () => {
      const { assignment } = await worker();
      const t = Date.UTC(2027, 2, 15, 15, 0, 0);
      await at(t);
      expect((await patch(assignment.id, { programId: programs.b })).status).toBe(200);
      expect(await service.contextAt(assignment.id, new Date(t - 1))).toMatchObject({
        kind: 'KNOWN',
        programId: programs.a,
      });
      expect(await service.contextAt(assignment.id, new Date(t))).toMatchObject({
        kind: 'KNOWN',
        programId: programs.b,
        provenance: 'TRANSITION',
      });
    });

    it('batched resolution equals individual resolution across a transition', async () => {
      const person = await w.person(owner);
      const { assignment } = await worker(programs.a, positions.teacher, person);
      await at(Date.UTC(2027, 2, 16, 15, 0, 0));
      expect((await patch(assignment.id, { programId: programs.b })).status).toBe(200);
      const batched = await service.resolveForPerson(person, '2027-03-14', '2027-03-18');
      for (const [key, outcome] of batched) {
        const [id, date] = key.split('|') as [string, string];
        let single: unknown;
        try {
          single = { ok: true, resolution: await service.resolvePolicy(id, date) };
        } catch (error) {
          single = { ok: false, code: (error as { code: string }).code };
        }
        expect(outcome.ok ? outcome : { ok: false, code: outcome.code }, key).toEqual(single);
      }
      expect(batched.get(`${assignment.id}|2027-03-16`)).toMatchObject({
        ok: false,
        code: 'POLICY_CONTEXT_UNRELIABLE',
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('historical scope authorization (S4 correction)', () => {
    let moved: string;
    beforeAll(async () => {
      const { assignment } = await worker(programs.a);
      moved = assignment.id;
      // Transfer A → B during 2027-03-20.
      await at(Date.UTC(2027, 2, 20, 15, 0, 0));
      expect((await patch(moved, { programId: programs.b })).status).toBe(200);
    });

    it('a reader of the old program sees dates before the transfer only; a reader of the new program sees dates after it only', async () => {
      expect((await resolve(readerA, moved, '2027-03-19')).status).toBe(200);
      problem(await resolve(readerA, moved, '2027-03-21'), 404, 'NOT_FOUND');
      problem(await resolve(readerB, moved, '2027-03-19'), 404, 'NOT_FOUND');
      expect((await resolve(readerB, moved, '2027-03-21')).status).toBe(200);
    });

    it('the transfer day is refused to PROGRAM readers (even of both programs) without a context diagnostic; organization readers get the policy answer', async () => {
      for (const reader of [readerA, readerB, readerAB]) {
        const p = problem(await resolve(reader, moved, '2027-03-20'), 404, 'NOT_FOUND');
        expect(p.attendancePolicyDiagnostic).toBeUndefined();
      }
      problem(await resolve(orgReader, moved, '2027-03-20'), 409, 'POLICY_CONTEXT_UNRELIABLE');
    });

    it('an ASSIGNMENT binding never bypasses historical scope', async () => {
      await bindRaw(policies.asg, 'ASSIGNMENT', moved);
      problem(await resolve(readerB, moved, '2027-03-19'), 404, 'NOT_FOUND');
      problem(await resolve(readerA, moved, '2027-03-20'), 404, 'NOT_FOUND');
      expect((await resolve(orgReader, moved, '2027-03-20')).status).toBe(200);
    });

    it('SELF reads its own assignment on every date, including the transfer day', async () => {
      const { assignment } = await worker(programs.a, positions.teacher, employeePerson);
      await at(Date.UTC(2027, 2, 22, 15, 0, 0));
      expect((await patch(assignment.id, { programId: programs.b })).status).toBe(200);
      expect((await resolve(employee, assignment.id, '2027-03-21')).status).toBe(200);
      problem(
        await resolve(employee, assignment.id, '2027-03-22'),
        409,
        'POLICY_CONTEXT_UNRELIABLE',
      );
      expect((await resolve(employee, assignment.id, '2027-03-23')).status).toBe(200);
    });

    it('4.1A-Q1: reconstructed legacy context never establishes PROGRAM scope; organization readers still resolve it', async () => {
      const { assignment: source } = await worker(programs.a);
      const baseline = new Date(Date.UTC(2027, 2, 27, 15, 0, 0));
      const legacyId = randomUUID();
      await prisma.$executeRaw`ALTER TABLE assignments DISABLE TRIGGER assignments_context_created`;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`
            INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
            SELECT ${legacyId}::uuid, engagement_id, person_id, position_id, program_id, start_date, now()
            FROM assignments WHERE id = ${source.id}::uuid`;
          await tx.$executeRaw`SELECT set_config('iok.assignment_context_writer', 'on', true)`;
          await tx.$executeRaw`
            INSERT INTO assignment_context_history (assignment_id, person_id, position_id, program_id,
              valid_from, valid_to, reliable, provenance)
            SELECT id, person_id, position_id, program_id, NULL::timestamptz, ${baseline}::timestamptz,
                   true, 'RECONSTRUCTED'
            FROM assignments WHERE id = ${legacyId}::uuid
            UNION ALL
            SELECT id, person_id, position_id, program_id, ${baseline}::timestamptz, NULL::timestamptz,
                   true, 'MIGRATION_BASELINE'
            FROM assignments WHERE id = ${legacyId}::uuid`;
        });
      } finally {
        await prisma.$executeRaw`ALTER TABLE assignments ENABLE TRIGGER assignments_context_created`;
      }
      problem(await resolve(readerA, legacyId, '2027-03-26'), 404, 'NOT_FOUND');
      expect((await resolve(orgReader, legacyId, '2027-03-26')).status).toBe(200);
      expect((await resolve(readerA, legacyId, '2027-03-28')).status).toBe(200);
    });

    it('unknown legacy context: refused to PROGRAM readers, unreliable for organization readers, never the current values', async () => {
      // Fixture: an assignment whose history was classified UNKNOWN_LEGACY by the 4.1A migration
      // (built as the migration builds it; the creation trigger is suspended for this insert).
      const { assignment: source } = await worker(programs.a);
      const baseline = new Date(Date.UTC(2027, 2, 25, 15, 0, 0));
      const legacyId = randomUUID();
      await prisma.$executeRaw`ALTER TABLE assignments DISABLE TRIGGER assignments_context_created`;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`
            INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
            SELECT ${legacyId}::uuid, engagement_id, person_id, position_id, program_id, start_date, now()
            FROM assignments WHERE id = ${source.id}::uuid`;
          await tx.$executeRaw`SELECT set_config('iok.assignment_context_writer', 'on', true)`;
          await tx.$executeRaw`
            INSERT INTO assignment_context_history (assignment_id, person_id, position_id, program_id,
              valid_from, valid_to, reliable, provenance)
            SELECT id, person_id, NULL::uuid, NULL::uuid, NULL::timestamptz, ${baseline}::timestamptz, false, 'UNKNOWN_LEGACY'
            FROM assignments WHERE id = ${legacyId}::uuid
            UNION ALL
            SELECT id, person_id, position_id, program_id, ${baseline}::timestamptz, NULL::timestamptz, true, 'MIGRATION_BASELINE'
            FROM assignments WHERE id = ${legacyId}::uuid`;
        });
      } finally {
        await prisma.$executeRaw`ALTER TABLE assignments ENABLE TRIGGER assignments_context_created`;
      }
      for (const date of ['2027-03-24', '2027-03-25']) {
        problem(await resolve(readerA, legacyId, date), 404, 'NOT_FOUND');
        const p = problem(
          await resolve(orgReader, legacyId, date),
          409,
          'POLICY_CONTEXT_UNRELIABLE',
        );
        expect(p.attendancePolicyDiagnostic?.cause).toBe('ASSIGNMENT_CONTEXT_UNRECORDED');
      }
      expect((await resolve(readerA, legacyId, '2027-03-26')).status).toBe(200);
      expect(await service.contextAt(legacyId, new Date(baseline.getTime() - 1))).toEqual({
        kind: 'UNKNOWN',
      });
      const view = await prisma.$queryRaw<{ invariant: string }[]>`
        SELECT invariant FROM attendance_invariant_violations`;
      expect(view).toEqual([]);
    });
  });
});
