import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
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
});
