import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthorizationService } from '../src/access/authorization.service.js';
import type { AuthContext } from '../src/auth/auth-context.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ageProtectedSql } from '../src/workforce/age-protection.js';
import { PeopleService } from '../src/workforce/people.service.js';
import {
  assignmentVisibleSql,
  nonSelf,
  personVisibleSql,
} from '../src/workforce/scope-coverage.js';
import { startApp, testConfig } from './helpers.js';
import { grantRole } from './support/access.js';
import { createTestUser } from './support/identity.js';
import { customRole } from './support/scoped-world.js';
import { addDays } from './support/work.js';

/**
 * The parity invariant of ARCHITECTURE §8.4 (Batch 2.8): for every actor and every record,
 * `covers(actor, record)` (scope resolvers + the record's facts, one statement per check)
 * equals membership in the SQL `listPredicate(actor)`, at the Person level AND the assignment
 * level, including age protection.
 *
 * Worlds are random but reproducible: each seed drives a small PRNG that builds programs,
 * Persons (adult, minor, unknown age), engagements, assignments (ended, ending today, current,
 * upcoming, cancelled), supervision (assignment and general; started, upcoming, ended,
 * cancelled) and actors with random ORGANIZATION, PROGRAM and ASSIGNED_PEOPLE grants. All rows
 * go in through SQL, with every database guard active. A mismatch fails with its seed; rerun
 * a single seed with `PARITY_SEED=<n>`.
 */
const SEEDS = process.env.PARITY_SEED
  ? [Number(process.env.PARITY_SEED)]
  : [11, 23, 37, 41, 59, 61, 73, 89, 97, 101, 113, 127];

/** mulberry32: a tiny deterministic PRNG. */
function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
    chance: (p: number) => next() < p,
  };
}

describe('scope parity: covers() === listPredicate() (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;
  let people: PeopleService;
  let today: string;
  let readRole: string;
  let minorsRole: string;
  let supervisorRole: string;
  let orgReadRole: string;
  let orgMinorsRole: string;
  let position: string;

  beforeAll(async () => {
    app = await startApp(testConfig());
    prisma = app.get(PrismaService);
    authz = app.get(AuthorizationService);
    people = app.get(PeopleService);
    today = await people.today(prisma);
    readRole = await customRole(app, 'Parity program reader', ['workforce.read'], ['PROGRAM']);
    minorsRole = await customRole(
      app,
      'Parity program minors',
      ['workforce.read_minors'],
      ['PROGRAM', 'ASSIGNED_PEOPLE'],
    );
    supervisorRole = await customRole(
      app,
      'Parity supervisor',
      ['workforce.read'],
      ['ASSIGNED_PEOPLE'],
    );
    orgReadRole = await customRole(app, 'Parity org reader', ['workforce.read'], ['ORGANIZATION']);
    orgMinorsRole = await customRole(
      app,
      'Parity org minors',
      ['workforce.read_minors'],
      ['ORGANIZATION'],
    );
    const pos = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO positions (id, title, updated_at)
      VALUES (gen_random_uuid(), ${`Parity Position ${randomUUID().slice(0, 8)}`}, now()) RETURNING id`;
    position = pos[0]!.id;
  });

  afterAll(async () => {
    await app.close();
  });

  async function buildWorld(seed: number) {
    const r = prng(seed);
    const tag = `${seed}-${randomUUID().slice(0, 6)}`;
    const programs: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO programs (id, name, updated_at)
        VALUES (gen_random_uuid(), ${`Parity ${tag} P${i}`}, now()) RETURNING id`;
      programs.push(rows[0]!.id);
    }
    const persons: string[] = [];
    const assignments: { id: string; person: string; start: string; end: string | null }[] = [];
    for (let i = 0; i < 28; i += 1) {
      const age = r.chance(0.7) ? 'KNOWN_ADULT' : r.chance(0.5) ? 'KNOWN_MINOR' : 'UNKNOWN';
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
        VALUES (gen_random_uuid(), 'Parity', ${`P${tag}-${i}`}, ${`parity|p${tag}-${i}`},
                ${age}::age_category, now()) RETURNING id`;
      const person = rows[0]!.id;
      persons.push(person);
      await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) VALUES (${person}::uuid, now())`;
      const e = await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
        VALUES (gen_random_uuid(), ${person}::uuid, 'VOLUNTEER', ${addDays(today, -400)}::date, now())
        RETURNING id`;
      const count = r.int(4);
      for (let k = 0; k < count; k += 1) {
        // ended long ago, ended yesterday, ends today (still current), current, upcoming
        const shape = r.int(5);
        const start =
          shape === 4 ? addDays(today, 1 + r.int(20)) : addDays(today, -(10 + r.int(300)));
        const end =
          shape === 0
            ? addDays(today, -(2 + r.int(5)))
            : shape === 1
              ? addDays(today, -1)
              : shape === 2
                ? today
                : r.chance(0.5)
                  ? null
                  : addDays(today, 5 + r.int(100));
        const realStart = end !== null && end < start ? end : start;
        const rowsA = await prisma.$queryRaw<{ id: string }[]>`
          INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, end_date, updated_at)
          VALUES (gen_random_uuid(), ${e[0]!.id}::uuid, ${person}::uuid, ${position}::uuid,
                  ${r.pick(programs)}::uuid, ${realStart}::date, ${end}::date, now())
          RETURNING id`;
        assignments.push({ id: rowsA[0]!.id, person, start: realStart, end });
        if (r.chance(0.12)) {
          await prisma.$executeRaw`
            UPDATE assignments SET status = 'CANCELLED', cancelled_at = now() WHERE id = ${rowsA[0]!.id}::uuid`;
        }
      }
    }
    // Supervision: SECONDARY, distinct pairs; guards may refuse some (cycles, mutual): skipped.
    for (let i = 0; i < 24; i += 1) {
      const supervisor = r.pick(persons);
      const window = r.int(4); // started & current, upcoming, ended, cancelled
      const start = window === 1 ? addDays(today, 1 + r.int(10)) : addDays(today, -(1 + r.int(60)));
      const end = window === 2 ? addDays(today, -1) : null;
      try {
        if (r.chance(0.6)) {
          const a = r.pick(assignments);
          if (a.person === supervisor) continue;
          const s = start < a.start ? a.start : start;
          const e2 = end ?? a.end;
          if (e2 !== null && e2 < s) continue;
          const rows = await prisma.$queryRaw<{ id: string }[]>`
            INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date, end_date)
            VALUES (gen_random_uuid(), ${supervisor}::uuid, ${a.id}::uuid, 'SECONDARY', ${s}::date, ${e2}::date)
            RETURNING id`;
          if (window === 3) await cancel(rows[0]!.id);
        } else {
          const supervisee = r.pick(persons);
          if (supervisee === supervisor) continue;
          const rows = await prisma.$queryRaw<{ id: string }[]>`
            INSERT INTO supervision_relationships (id, supervisor_person_id, supervisee_person_id, kind, start_date, end_date)
            VALUES (gen_random_uuid(), ${supervisor}::uuid, ${supervisee}::uuid, 'SECONDARY', ${start}::date, ${end}::date)
            RETURNING id`;
          if (window === 3) await cancel(rows[0]!.id);
        }
      } catch {
        // A guard refused this random relationship (cancelled assignment, cycle, mutual,
        // duplicate): the world simply does not contain it.
      }
    }
    // Actors: random grant mixes.
    const actors: AuthContext[] = [];
    const linked = new Set<string>();
    for (let i = 0; i < 9; i += 1) {
      const user = await createTestUser(app, { displayName: `Parity Actor ${tag}-${i}` });
      let personId: string | null = null;
      const mix = r.int(6);
      if (mix === 0) await grantRole(app, user.id, { id: orgReadRole }, 'ORGANIZATION');
      for (const p of programs) {
        if (r.chance(mix === 1 ? 0.6 : 0.3))
          await grantRole(app, user.id, { id: readRole }, 'PROGRAM', { scopeId: p });
        if (r.chance(0.25))
          await grantRole(app, user.id, { id: minorsRole }, 'PROGRAM', { scopeId: p });
      }
      if (r.chance(0.2)) await grantRole(app, user.id, { id: orgMinorsRole }, 'ORGANIZATION');
      if (r.chance(0.6)) {
        const candidate = r.pick(persons);
        if (!linked.has(candidate)) {
          linked.add(candidate);
          personId = candidate;
          await prisma.user.update({ where: { id: user.id }, data: { personId } });
          await grantRole(app, user.id, { id: supervisorRole }, 'ASSIGNED_PEOPLE', {
            scopeId: personId,
          });
          if (r.chance(0.4)) {
            await grantRole(app, user.id, { id: minorsRole }, 'ASSIGNED_PEOPLE', {
              scopeId: personId,
            });
          }
          // Sometimes the anchor's link points elsewhere later: covered by the resolvers'
          // live-link check; here the grant stays valid.
        }
      }
      actors.push({
        user: { id: user.id, email: user.email, displayName: 'x', personId },
      } as unknown as AuthContext);
    }
    return { persons, assignments, actors };
  }

  async function cancel(id: string) {
    await prisma.$executeRaw`
      UPDATE supervision_relationships SET status = 'CANCELLED', cancelled_at = now(), version = version + 1
      WHERE id = ${id}::uuid`;
  }

  for (const seed of SEEDS) {
    it(`seed ${seed}: persons and assignments agree for every actor`, async () => {
      const world = await buildWorld(seed);
      const mismatches: string[] = [];
      let personChecks = 0;
      let assignmentChecks = 0;
      for (const auth of world.actors) {
        const grants = await authz.loadGrants(auth.user.id);
        const access = await people.accessFrom(auth, grants);
        // listPredicate: Persons.
        const listed = new Set(
          (
            await prisma.$queryRaw<{ id: string }[]>`
              SELECT p.id FROM persons p LEFT JOIN person_protected_details d ON d.person_id = p.id
              WHERE p.id = ANY(${world.persons}::uuid[])
                AND ${personVisibleSql(
                  access.scope.read,
                  access.scope.readMinors,
                  Prisma.raw('p.id'),
                  today,
                  ageProtectedSql(Prisma.raw('p'), Prisma.raw('d'), today),
                )}`
          ).map((row) => row.id),
        );
        for (const id of world.persons) {
          const person = await people.loadPerson(prisma, id, today);
          const covers = person !== null && (await people.canSee(access, person));
          personChecks += 1;
          if (covers !== listed.has(id)) {
            mismatches.push(
              `seed ${seed} actor ${auth.user.id} person ${id}: covers=${covers} list=${listed.has(id)}`,
            );
          }
        }
        // listPredicate: assignments.
        const listedA = new Set(
          (
            await prisma.$queryRaw<{ id: string }[]>`
              SELECT a.id FROM assignments a
              WHERE a.id = ANY(${world.assignments.map((a) => a.id)}::uuid[])
                AND ${assignmentVisibleSql(access.scope.read, access.scope.readMinors, 'a', today)}`
          ).map((row) => row.id),
        );
        for (const a of world.assignments) {
          const holder = await people.loadPerson(prisma, a.person, today);
          const readCovers =
            access.scope.read.org ||
            (await authz.grantsCover(nonSelf(grants), auth, 'workforce.read', {
              type: 'assignment',
              assignmentId: a.id,
              asOf: today,
            }));
          const covers =
            readCovers &&
            holder !== null &&
            (!holder.age_protected ||
              (await people.covered(access, 'workforce.read_minors', a.person)));
          assignmentChecks += 1;
          if (covers !== listedA.has(a.id)) {
            mismatches.push(
              `seed ${seed} actor ${auth.user.id} assignment ${a.id}: covers=${covers} list=${listedA.has(a.id)}`,
            );
          }
        }
      }
      expect(mismatches, `parity mismatches (rerun with PARITY_SEED=${seed})`).toEqual([]);
      expect(personChecks).toBe(world.actors.length * world.persons.length);
      expect(assignmentChecks).toBe(world.actors.length * world.assignments.length);
    }, 120_000);
  }

  it('the worlds exercise every kind of coverage (non-vacuous)', async () => {
    const counts = await prisma.$queryRaw<{ scope: string; n: number }[]>`
      SELECT g.scope_type::text AS scope, count(*)::int AS n FROM user_role_grants g
      JOIN users u ON u.id = g.user_id
      WHERE u.display_name LIKE 'Parity Actor %' AND g.revoked_at IS NULL
      GROUP BY 1`;
    const byScope = Object.fromEntries(counts.map((c) => [c.scope, c.n]));
    expect(byScope.PROGRAM ?? 0).toBeGreaterThan(10);
    expect(byScope.ASSIGNED_PEOPLE ?? 0).toBeGreaterThan(3);
    expect(byScope.ORGANIZATION ?? 0).toBeGreaterThan(0);
  });
});
