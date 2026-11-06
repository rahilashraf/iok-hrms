import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema, programOversightSchema } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Batch 2.7 interleavings. Supervision mutations take the access-control lock SHARED, then the
 * Persons involved FOR UPDATE in ascending id order, then the assignment FOR SHARE. Person-level
 * inserts also take a transaction advisory lock in the database guard, so two relationships
 * that only form a cycle together (with no Person in common) cannot both commit.
 */
describe('supervision concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let hr: Actor;
  let program: string;
  let other: string;
  let position: string;
  const today = torontoToday();
  const past = addDays(today, -30);

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER']);
    hr = await actorWithPermissions(app, [
      'workforce.read',
      'workforce.manage',
      'assignments.manage',
    ]);
    program = await w.program(owner);
    other = await w.program(owner);
    position = await w.position(owner);
  });

  afterAll(async () => {
    await app.close();
  });

  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

  async function worker(programs: string[] = [program]) {
    const person = await w.person(owner);
    const e = await w.engagement(hr, person, { kind: 'EMPLOYMENT', startDate: past });
    const assignments: string[] = [];
    for (const programId of programs) {
      assignments.push(
        (await w.assignment(hr, e.id, { positionId: position, programId, startDate: past })).id,
      );
    }
    return { person, engagement: e.id, assignments };
  }

  const general = (supervisee: string, supervisor: string) =>
    w.call(
      hr,
      'post',
      `/people/${supervisee}/supervision`,
      {
        supervisorPersonId: supervisor,
        kind: 'PRIMARY',
        startDate: today,
        reason: 'Race (synthetic)',
      },
      randomUUID(),
    );

  const onAssignment = (assignment: string, supervisor: string, kind = 'PRIMARY') =>
    w.call(
      hr,
      'post',
      `/assignments/${assignment}/supervision`,
      { supervisorPersonId: supervisor, kind, startDate: today },
      randomUUID(),
    );

  it('two simultaneous general relationships forming a 2-cycle: exactly one is created', async () => {
    const a = await worker();
    const b = await worker();
    const results = await Promise.all([general(b.person, a.person), general(a.person, b.person)]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'CONFLICT']);
    expect(
      await prisma.supervisionRelationship.count({
        where: { superviseePersonId: { in: [a.person, b.person] } },
      }),
    ).toBe(1);
  });

  it('a cycle closed by two relationships with no Person in common: the second waits, then is refused', async () => {
    // Existing: B → C and D → A. New: A → B (held open below) and C → D would close A→B→C→D→A.
    const [a, b, c, d] = [await worker(), await worker(), await worker(), await worker()];
    expect((await general(c.person, b.person)).status).toBe(201);
    expect((await general(a.person, d.person)).status).toBe(201);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const holding = new Promise<void>((resolve) => (inserted = resolve));
    const held = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          INSERT INTO supervision_relationships (id, supervisor_person_id, supervisee_person_id, kind, start_date)
          VALUES (gen_random_uuid(), ${a.person}::uuid, ${b.person}::uuid, 'PRIMARY', ${today}::date)`;
        inserted();
        await gate;
      },
      { timeout: 20_000 },
    );
    await holding;
    const racing = general(d.person, c.person).then((res) => res);
    // The guard's advisory lock makes the API's insert wait for the open transaction.
    expect(await settlesWithin(racing, 1_000)).toBe(false);
    release();
    await held;
    expect(codeOf(await racing)).toBe('CONFLICT');
    expect(
      await prisma.supervisionRelationship.count({ where: { superviseePersonId: d.person } }),
    ).toBe(0);
  });

  it('a long cycle (12 Persons) is detected', async () => {
    const people: string[] = [];
    for (let i = 0; i < 12; i += 1) people.push((await worker()).person);
    for (let i = 0; i < 11; i += 1)
      expect((await general(people[i + 1]!, people[i]!)).status).toBe(201);
    expect(codeOf(await general(people[0]!, people[11]!))).toBe('CONFLICT');
  });

  it('simultaneous same-program mutual assignment supervision: exactly one is created', async () => {
    const x = await worker();
    const y = await worker();
    const results = await Promise.all([
      onAssignment(y.assignments[0]!, x.person),
      onAssignment(x.assignments[0]!, y.person),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'CONFLICT']);
  });

  it('PostgreSQL: a same-program mutual pair inserted concurrently waits, then the second is refused', async () => {
    const x = await worker();
    const y = await worker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const ready = new Promise<void>((resolve) => (inserted = resolve));
    const held = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
          VALUES (gen_random_uuid(), ${y.person}::uuid, ${x.assignments[0]!}::uuid, 'SECONDARY', ${today}::date)`;
        inserted();
        await gate;
      },
      { timeout: 20_000 },
    );
    await ready;
    // The reverse direction, in SQL on another connection (no API Person locks).
    const racing = prisma.$executeRaw`
      INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
      VALUES (gen_random_uuid(), ${x.person}::uuid, ${y.assignments[0]!}::uuid, 'SECONDARY', ${today}::date)`.then(
      () => 'committed',
      () => 'refused',
    );
    expect(await settlesWithin(racing, 1_000)).toBe(false);
    release();
    await held;
    expect(await racing).toBe('refused');
    expect(
      await prisma.supervisionRelationship.count({
        where: { assignmentId: { in: [x.assignments[0]!, y.assignments[0]!] } },
      }),
    ).toBe(1);
  });

  it('simultaneous cross-program mutual supervision: both are created (P41)', async () => {
    const x = await worker([program]);
    const y = await worker([other]);
    const results = await Promise.all([
      onAssignment(y.assignments[0]!, x.person),
      onAssignment(x.assignments[0]!, y.person),
    ]);
    expect(results.map(codeOf)).toEqual(['201', '201']);
    const warnings = results.map((r) => (r.body as { warnings: string[] }).warnings.length).sort();
    // The later of the two sees the earlier and carries the warning.
    expect(warnings).toEqual([0, 1]);
  });

  it('two simultaneous PRIMARY supervisors for one assignment: exactly one is created', async () => {
    const t = await worker();
    const s1 = await worker();
    const s2 = await worker();
    const results = await Promise.all([
      onAssignment(t.assignments[0]!, s1.person),
      onAssignment(t.assignments[0]!, s2.person),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'CONFLICT']);
  });

  it('ending an assignment while supervision is added: serialized, never outside the assignment', async () => {
    for (let round = 0; round < 3; round += 1) {
      const t = await worker();
      const s = await worker();
      const [ended, added] = await Promise.all([
        w.call(hr, 'post', `/assignments/${t.assignments[0]!}/end`, {
          version: 1,
          endDate: addDays(today, 5),
          endReasonCategory: 'COMPLETED',
          reason: 'Race',
        }),
        onAssignment(t.assignments[0]!, s.person),
      ]);
      expect([200, 409]).toContain(ended.status);
      expect([201, 400, 409]).toContain(added.status);
      const outside = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM supervision_relationships r JOIN assignments a ON a.id = r.assignment_id
        WHERE a.id = ${t.assignments[0]!}::uuid AND r.status = 'ACTIVE'
          AND (r.start_date < a.start_date OR (a.end_date IS NOT NULL AND (r.end_date IS NULL OR r.end_date > a.end_date)))`;
      expect(outside[0]?.n).toBe(0);
    }
  });

  it('deactivating a Person while they are made a supervisee: never an inactive Person with open supervision', async () => {
    const s = await worker();
    const p = await w.person(owner);
    const [deactivated, added] = await Promise.all([
      w.call(hr, 'post', `/people/${p}/deactivate`, { version: 1, reason: 'Race' }),
      general(p, s.person),
    ]);
    const person = await prisma.person.findUniqueOrThrow({ where: { id: p } });
    const open = await prisma.supervisionRelationship.count({
      where: { superviseePersonId: p, status: 'ACTIVE' },
    });
    if (person.status === 'INACTIVE') {
      expect(deactivated.status).toBe(200);
      expect(open).toBe(0);
      expect(added.status).toBe(409);
    } else {
      expect(added.status).toBe(201);
      expect(deactivated.status).toBe(409);
      expect(open).toBe(1);
    }
  });

  // -------------------------------------------------------------------------
  // Program oversight: overlapping finite designations of one Person, program and role.
  // The open-ended case is also covered by the partial unique index; finite dates are not, so
  // the guard itself must serialize concurrent inserts (API and direct SQL alike).
  // -------------------------------------------------------------------------
  describe('program oversight', () => {
    const designate = (programId: string, personId: string, body: Record<string, unknown>) =>
      w.call(
        hr,
        'post',
        `/organization/programs/${programId}/oversight`,
        { personId, role: 'COORDINATOR', reason: 'Race (synthetic)', ...body },
        randomUUID(),
      );

    const insertSql = (
      tx: Pick<PrismaService, '$executeRaw'>,
      programId: string,
      personId: string,
      role: 'COORDINATOR' | 'SUPERVISOR',
      start: string,
      end: string,
    ) => tx.$executeRaw`
      INSERT INTO program_oversight (id, program_id, person_id, role, start_date, end_date)
      VALUES (gen_random_uuid(), ${programId}::uuid, ${personId}::uuid, ${role}::oversight_role,
              ${start}::date, ${end}::date)`;

    /** Open a transaction that inserts a designation and stays open until released. */
    async function holdInsert(
      programId: string,
      personId: string,
      role: 'COORDINATOR' | 'SUPERVISOR',
      start: string,
      end: string,
    ) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let inserted!: () => void;
      const ready = new Promise<void>((resolve) => (inserted = resolve));
      const done = prisma.$transaction(
        async (tx) => {
          await insertSql(tx, programId, personId, role, start, end);
          inserted();
          await gate;
        },
        { timeout: 20_000 },
      );
      await ready;
      return { release, done };
    }

    const countFor = async (programId: string, personId: string) =>
      prisma.programOversight.count({ where: { programId, personId, status: 'ACTIVE' } });

    it('API: two simultaneous overlapping finite designations: exactly one is created', async () => {
      const programId = await w.program(owner);
      const c = await worker();
      for (let round = 0; round < 3; round += 1) {
        const start = addDays(today, 100 * round);
        const results = await Promise.all([
          designate(programId, c.person, { startDate: start, endDate: addDays(start, 30) }),
          designate(programId, c.person, {
            startDate: addDays(start, 10),
            endDate: addDays(start, 40),
          }),
        ]);
        expect(results.map(codeOf).sort()).toEqual(['201', 'CONFLICT']);
      }
      expect(await countFor(programId, c.person)).toBe(3);
    });

    it('PostgreSQL: a second overlapping finite insert waits for the first, then is refused', async () => {
      const programId = await w.program(owner);
      const c = await worker();
      const held = await holdInsert(programId, c.person, 'COORDINATOR', today, addDays(today, 30));
      // Another connection, directly in SQL, bypassing the API's Person row lock.
      const racing = insertSql(
        prisma,
        programId,
        c.person,
        'COORDINATOR',
        addDays(today, 10),
        addDays(today, 40),
      ).then(
        () => 'committed',
        () => 'refused',
      );
      expect(await settlesWithin(racing, 1_000)).toBe(false);
      held.release();
      await held.done;
      expect(await racing).toBe('refused');
      expect(await countFor(programId, c.person)).toBe(1);
    });

    it('PostgreSQL: when the first transaction rolls back, the waiting insert succeeds', async () => {
      const programId = await w.program(owner);
      const c = await worker();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let inserted!: () => void;
      const ready = new Promise<void>((resolve) => (inserted = resolve));
      const first = prisma
        .$transaction(
          async (tx) => {
            await insertSql(tx, programId, c.person, 'COORDINATOR', today, addDays(today, 30));
            inserted();
            await gate;
            throw new Error('roll back (synthetic)');
          },
          { timeout: 20_000 },
        )
        .catch(() => 'rolled back');
      await ready;
      const racing = insertSql(
        prisma,
        programId,
        c.person,
        'COORDINATOR',
        addDays(today, 10),
        addDays(today, 40),
      ).then(
        () => 'committed',
        () => 'refused',
      );
      expect(await settlesWithin(racing, 1_000)).toBe(false);
      release();
      expect(await first).toBe('rolled back');
      expect(await racing).toBe('committed');
      expect(await countFor(programId, c.person)).toBe(1);
    });

    it('PostgreSQL: disjoint dates, another role, Person or program never wait or conflict', async () => {
      const programId = await w.program(owner);
      const otherProgram = await w.program(owner);
      const c = await worker();
      const d = await worker();
      const held = await holdInsert(programId, c.person, 'COORDINATOR', today, addDays(today, 30));
      try {
        const independent = [
          insertSql(
            prisma,
            programId,
            c.person,
            'COORDINATOR',
            addDays(today, 31),
            addDays(today, 60),
          ),
          insertSql(prisma, programId, c.person, 'SUPERVISOR', today, addDays(today, 30)),
          insertSql(prisma, programId, d.person, 'COORDINATOR', today, addDays(today, 30)),
          insertSql(prisma, otherProgram, c.person, 'COORDINATOR', today, addDays(today, 30)),
        ];
        // Disjoint dates wait for the same key (they are checked against it), the others not.
        expect(await settlesWithin(Promise.all(independent.slice(1)), 3_000)).toBe(true);
        held.release();
        await held.done;
        await Promise.all(independent);
      } finally {
        held.release();
      }
      expect(await countFor(programId, c.person)).toBe(3);
    });

    it('program deactivation during an uncommitted designation waits, then is refused', async () => {
      const programId = await w.program(owner);
      const c = await worker();
      const held = await holdInsert(programId, c.person, 'COORDINATOR', today, addDays(today, 30));
      const deactivating = w.call(owner, 'post', `/organization/programs/${programId}/deactivate`, {
        version: 1,
        reason: 'Closed (synthetic)',
      });
      expect(await settlesWithin(deactivating, 1_000)).toBe(false);
      held.release();
      await held.done;
      expect(codeOf(await deactivating)).toBe('CONFLICT');
      expect((await prisma.program.findUniqueOrThrow({ where: { id: programId } })).status).toBe(
        'ACTIVE',
      );
    });

    it('Person deactivation racing a designation: never an inactive Person with open oversight', async () => {
      const programId = await w.program(owner);
      // A Person without engagements may be deactivated; P33 makes the API refuse to designate
      // them, so the race is exercised against the database guard directly.
      const p = await w.person(owner);
      const held = await holdInsert(programId, p, 'SUPERVISOR', today, addDays(today, 30));
      const deactivating = w.call(hr, 'post', `/people/${p}/deactivate`, {
        version: 1,
        reason: 'Left (synthetic)',
      });
      expect(await settlesWithin(deactivating, 1_000)).toBe(false);
      held.release();
      await held.done;
      expect(codeOf(await deactivating)).toBe('CONFLICT');
      expect((await prisma.person.findUniqueOrThrow({ where: { id: p } })).status).toBe('ACTIVE');
    });

    it('cancelling a designation frees its dates; an uncommitted cancel is not relied on', async () => {
      const programId = await w.program(owner);
      const c = await worker();
      const first = programOversightSchema.parse(
        (await designate(programId, c.person, { startDate: today, endDate: addDays(today, 30) }))
          .body,
      );
      // Cancel held open: a concurrent overlapping create sees the committed ACTIVE row and is
      // refused (conservative), never both active.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let cancelled!: () => void;
      const ready = new Promise<void>((resolve) => (cancelled = resolve));
      const cancelling = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`
            UPDATE program_oversight SET status = 'CANCELLED', cancelled_at = now(), version = version + 1
            WHERE id = ${first.id}::uuid`;
          cancelled();
          await gate;
        },
        { timeout: 20_000 },
      );
      await ready;
      const during = await designate(programId, c.person, {
        startDate: addDays(today, 5),
        endDate: addDays(today, 20),
      });
      expect(codeOf(during)).toBe('CONFLICT');
      release();
      await cancelling;
      // Once the cancellation is committed, the dates are free.
      expect(
        codeOf(
          await designate(programId, c.person, {
            startDate: addDays(today, 5),
            endDate: addDays(today, 20),
          }),
        ),
      ).toBe('201');
      expect(await countFor(programId, c.person)).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // PRIMARY and duplicate rules in the database (migration 20261109140000): per target, no
  // overlapping ACTIVE relationship from the same supervisor and at most one overlapping ACTIVE
  // PRIMARY. Inclusive end dates.
  // -------------------------------------------------------------------------
  describe('PRIMARY and duplicate rules (database)', () => {
    type Target = { assignment?: string; supervisee?: string };
    const insertSup = (
      tx: Pick<PrismaService, '$executeRaw'>,
      supervisor: string,
      target: Target,
      kind: 'PRIMARY' | 'SECONDARY',
      start: string,
      end: string | null = null,
    ) => tx.$executeRaw`
      INSERT INTO supervision_relationships
        (id, supervisor_person_id, assignment_id, supervisee_person_id, kind, start_date, end_date)
      VALUES (gen_random_uuid(), ${supervisor}::uuid, ${target.assignment ?? null}::uuid,
              ${target.supervisee ?? null}::uuid, ${kind}::supervision_kind, ${start}::date,
              ${end}::date)`;
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => {
          const m = String((e as Error)?.message ?? e);
          if (m.includes('deadlock')) return 'deadlock';
          if (m.includes('overlapping primary')) return 'primary';
          if (m.includes('from this supervisor')) return 'duplicate';
          if (m.includes('cycle of general supervision')) return 'cycle';
          if (m.includes('mutual supervision within the same program')) return 'mutual';
          return `other: ${m.slice(0, 120)}`;
        },
      );

    /** Hold an inserting transaction open until released (commit, or roll back on request). */
    async function hold(work: (tx: Pick<PrismaService, '$executeRaw'>) => Promise<unknown>) {
      let release!: (rollback?: boolean) => void;
      const gate = new Promise<boolean>((resolve) => (release = (rb = false) => resolve(rb)));
      let ready!: () => void;
      const started = new Promise<void>((resolve) => (ready = resolve));
      const done = prisma
        .$transaction(
          async (tx) => {
            await work(tx);
            ready();
            if (await gate) throw new Error('roll back (synthetic)');
          },
          { timeout: 20_000 },
        )
        .then(
          () => 'committed',
          () => 'rolled back',
        );
      await started;
      return { release, done };
    }

    it('direct SQL: refuses a second overlapping PRIMARY and same-supervisor overlaps, per target', async () => {
      const t = await worker();
      const [s1, s2] = [await worker(), await worker()];
      const a = { assignment: t.assignments[0]! };
      expect(await outcome(insertSup(prisma, s1.person, a, 'PRIMARY', today))).toBe('ok');
      expect(await outcome(insertSup(prisma, s2.person, a, 'PRIMARY', addDays(today, 5)))).toBe(
        'primary',
      );
      // The same supervisor again, even as SECONDARY: a duplicate.
      expect(await outcome(insertSup(prisma, s1.person, a, 'SECONDARY', addDays(today, 1)))).toBe(
        'duplicate',
      );
      // General supervision is a separate target with the same rules.
      const g = { supervisee: t.person };
      expect(await outcome(insertSup(prisma, s1.person, g, 'PRIMARY', today))).toBe('ok');
      expect(await outcome(insertSup(prisma, s2.person, g, 'PRIMARY', today))).toBe('primary');
      expect(await outcome(insertSup(prisma, s1.person, g, 'SECONDARY', today))).toBe('duplicate');
    });

    it('keeps unlimited distinct SECONDARY supervisors, other targets and cross-program mutual supervision', async () => {
      const t = await worker([program, other]);
      const a = { assignment: t.assignments[0]! };
      const p = await worker();
      expect(await outcome(insertSup(prisma, p.person, a, 'PRIMARY', today))).toBe('ok');
      for (let i = 0; i < 5; i += 1) {
        const s = await worker();
        expect(await outcome(insertSup(prisma, s.person, a, 'SECONDARY', today))).toBe('ok');
      }
      // The same supervisor's PRIMARY on another target (the holder's other assignment).
      expect(
        await outcome(
          insertSup(prisma, p.person, { assignment: t.assignments[1]! }, 'PRIMARY', today),
        ),
      ).toBe('ok');
      // Cross-program mutual: the holder supervises the supervisor's assignment elsewhere.
      const q = await worker([other]);
      expect(await outcome(insertSup(prisma, q.person, a, 'SECONDARY', today))).toBe('ok');
      expect(
        await outcome(
          insertSup(prisma, t.person, { assignment: q.assignments[0]! }, 'PRIMARY', today),
        ),
      ).toBe('ok');
    });

    it('boundary dates (inclusive end), ended history and cancelled rows', async () => {
      const t = await worker();
      const [s1, s2, s3] = [await worker(), await worker(), await worker()];
      const g = { supervisee: t.person };
      const d = addDays(today, 20);
      // History: a PRIMARY that ended long ago does not block today's.
      expect(
        await outcome(
          insertSup(prisma, s1.person, g, 'PRIMARY', addDays(today, -300), addDays(today, -200)),
        ),
      ).toBe('ok');
      expect(await outcome(insertSup(prisma, s2.person, g, 'PRIMARY', today, d))).toBe('ok');
      // Starting on the last day overlaps (inclusive end); the day after does not.
      expect(await outcome(insertSup(prisma, s3.person, g, 'PRIMARY', d))).toBe('primary');
      expect(await outcome(insertSup(prisma, s3.person, g, 'PRIMARY', addDays(d, 1)))).toBe('ok');
      // The same supervisor again on non-overlapping dates is fine; ending before the other
      // starts is fine too.
      expect(
        await outcome(
          insertSup(prisma, s2.person, g, 'SECONDARY', addDays(today, -100), addDays(today, -1)),
        ),
      ).toBe('ok');
      expect(
        await outcome(insertSup(prisma, s2.person, g, 'SECONDARY', addDays(today, -100), today)),
      ).toBe('duplicate');
      // A cancelled PRIMARY never counts.
      const t2 = await worker();
      const g2 = { supervisee: t2.person };
      await insertSup(prisma, s1.person, g2, 'PRIMARY', today);
      await prisma.$executeRaw`
        UPDATE supervision_relationships SET status = 'CANCELLED', cancelled_at = now(), version = version + 1
        WHERE supervisee_person_id = ${t2.person}::uuid`;
      expect(await outcome(insertSup(prisma, s2.person, g2, 'PRIMARY', today))).toBe('ok');
      expect(await outcome(insertSup(prisma, s1.person, g2, 'PRIMARY', addDays(today, 30)))).toBe(
        'primary',
      );
    });

    it('concurrent PRIMARY for one target: the second waits, then is refused (commit) or proceeds (rollback)', async () => {
      const t = await worker();
      const [s1, s2, s3] = [await worker(), await worker(), await worker()];
      const a = { assignment: t.assignments[0]! };
      // Commit: exactly one PRIMARY.
      let held = await hold((tx) =>
        insertSup(tx, s1.person, a, 'PRIMARY', today, addDays(today, 30)),
      );
      let racing = outcome(insertSup(prisma, s2.person, a, 'PRIMARY', addDays(today, 30)));
      expect(await settlesWithin(racing, 1_000)).toBe(false);
      held.release();
      expect(await held.done).toBe('committed');
      expect(await racing).toBe('primary');
      // Rollback: the waiting insert proceeds.
      const t2 = await worker();
      const b = { assignment: t2.assignments[0]! };
      held = await hold((tx) => insertSup(tx, s1.person, b, 'PRIMARY', today));
      racing = outcome(insertSup(prisma, s2.person, b, 'PRIMARY', today));
      expect(await settlesWithin(racing, 1_000)).toBe(false);
      held.release(true);
      expect(await held.done).toBe('rolled back');
      expect(await racing).toBe('ok');
      // A concurrent SECONDARY for the same target waits for the lock, then succeeds.
      held = await hold((tx) => insertSup(tx, s3.person, b, 'SECONDARY', today));
      const secondary = outcome(insertSup(prisma, s1.person, b, 'SECONDARY', today));
      expect(await settlesWithin(secondary, 1_000)).toBe(false);
      held.release();
      expect(await held.done).toBe('committed');
      expect(await secondary).toBe('ok');
      // Another assignment never waits. (General supervision inserts all wait for one another:
      // since migration 20261109120000 they share the P41 cycle lock, by design.)
      const t3 = await worker();
      const t4 = await worker();
      held = await hold((tx) =>
        insertSup(tx, s1.person, { assignment: t3.assignments[0]! }, 'PRIMARY', today),
      );
      try {
        expect(
          await settlesWithin(
            outcome(
              insertSup(prisma, s2.person, { assignment: t4.assignments[0]! }, 'PRIMARY', today),
            ),
            3_000,
          ),
        ).toBe(true);
      } finally {
        held.release();
        await held.done;
      }
      const primaries = await prisma.supervisionRelationship.count({
        where: {
          assignmentId: { in: [a.assignment, b.assignment] },
          kind: 'PRIMARY',
          status: 'ACTIVE',
        },
      });
      expect(primaries).toBe(2);
    });

    it('concurrent same-supervisor duplicates for one target: exactly one is created', async () => {
      const t = await worker();
      const s = await worker();
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          outcome(
            insertSup(
              prisma,
              s.person,
              { supervisee: t.person },
              i % 2 ? 'PRIMARY' : 'SECONDARY',
              today,
            ),
          ),
        ),
      );
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(results.every((r) => ['ok', 'primary', 'duplicate'].includes(r))).toBe(true);
    });

    it('lock ordering: a burst of mixed concurrent inserts never deadlocks and keeps every invariant', async () => {
      const people = [
        await worker([program, other]),
        await worker([program, other]),
        await worker([program, other]),
        await worker([program, other]),
      ];
      const jobs: Array<Promise<string>> = [];
      for (const s of people) {
        for (const t of people) {
          if (s === t) continue;
          for (const assignment of t.assignments) {
            for (const kind of ['PRIMARY', 'SECONDARY'] as const) {
              jobs.push(outcome(insertSup(prisma, s.person, { assignment }, kind, today)));
            }
          }
          jobs.push(
            outcome(insertSup(prisma, s.person, { supervisee: t.person }, 'PRIMARY', today)),
          );
        }
      }
      const results = await Promise.all(jobs);
      expect(results.filter((r) => r === 'deadlock')).toEqual([]);
      // Only the expected refusals: PRIMARY, duplicate, P41 cycle and same-program mutual.
      expect(results.filter((r) => r.startsWith('other'))).toEqual([]);
      const ids = people.map((p) => p.person);
      const violations = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM supervision_relationships a
        JOIN supervision_relationships b
          ON a.id < b.id AND a.status = 'ACTIVE' AND b.status = 'ACTIVE'
         AND a.assignment_id IS NOT DISTINCT FROM b.assignment_id
         AND a.supervisee_person_id IS NOT DISTINCT FROM b.supervisee_person_id
         AND (a.supervisor_person_id = b.supervisor_person_id OR (a.kind = 'PRIMARY' AND b.kind = 'PRIMARY'))
        WHERE a.supervisor_person_id = ANY(${ids}::uuid[])`;
      expect(violations[0]?.n).toBe(0);
    });
  });
});
