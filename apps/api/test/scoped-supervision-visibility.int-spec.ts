import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  assignmentListResponseSchema,
  assignmentSchema,
  myAssignmentsResponseSchema,
  personHistoryResponseSchema,
  personSupervisionResponseSchema,
  programOversightListResponseSchema,
  supervisionCreateResponseSchema,
  supervisionListResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { customRole } from './support/scoped-world.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Batch 2.8 review R1 and R7 (approved 2026-11-06, PR #21 review), synthetic data only:
 * - R7: a unit-scope reader is never given another Person's name or id merely because that
 *   Person supervises (or is designated for) something the reader can see. The supervisor must
 *   be covered by the reader's `workforce.read` (and `workforce.read_minors` when
 *   age-protected), or be the reader's own Person. Checked on every projection: assignment and
 *   person supervision lists, `primarySupervisor`, history, oversight, end and cancel.
 *   `/me/assignments` (self-service) and organization-wide readers are unchanged.
 * - R1: unit-scope readers do not see assignment supervision that ended before the
 *   assignment's most recent transfer into its current program; current relationships stay.
 *   The cutoff comes from the append-only transfer history, guarded by a database trigger.
 */
describe('Batch 2.8 review R1 and R7: supervision visibility (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let hr: Actor;
  let programA: string;
  let programB: string;
  let programC: string;
  let position: string;
  let readerRole: string;
  let minorsReaderRole: string;
  let managerRole: string;
  let supervisorRole: string;
  const today = torontoToday();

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
    owner = await actorWith(app, ['OWNER'], 'Synthetic Visibility Owner');
    hr = await actorWithPermissions(
      app,
      [
        'workforce.read',
        'workforce.manage',
        'workforce.read_minors',
        'workforce.read_protected',
        'assignments.manage',
      ],
      'Synthetic Visibility HR',
    );
    programA = await w.program(owner, `Synthetic Program A ${w.letters()}`);
    programB = await w.program(owner, `Synthetic Program B ${w.letters()}`);
    programC = await w.program(owner, `Synthetic Program C ${w.letters()}`);
    position = await w.position(owner);
    readerRole = await customRole(app, 'Visibility reader', ['workforce.read'], ['PROGRAM']);
    minorsReaderRole = await customRole(
      app,
      'Visibility minors reader',
      ['workforce.read', 'workforce.read_minors'],
      ['PROGRAM'],
    );
    managerRole = await customRole(
      app,
      'Visibility manager',
      ['workforce.read', 'assignments.manage'],
      ['PROGRAM'],
    );
    supervisorRole = await customRole(
      app,
      'Visibility supervisor',
      ['workforce.read'],
      ['ASSIGNED_PEOPLE'],
    );
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const get = async (actor: Actor, path: string) => w.ok(await w.call(actor, 'get', path), 200);

  async function programActor(
    roles: readonly { role: string; program: string }[],
    name: string,
    linkTo: string | null = null,
  ): Promise<Actor> {
    const user = await createTestUser(app, { displayName: `Synthetic ${name}` });
    if (linkTo) await prisma.user.update({ where: { id: user.id }, data: { personId: linkTo } });
    for (const r of roles)
      await grantRole(app, user.id, { id: r.role }, 'PROGRAM', { scopeId: r.program });
    return { user, session: await signIn(app, user) };
  }

  /** A Person with one current assignment in `programId`. */
  async function worker(
    programId: string,
    age: 'KNOWN_ADULT' | 'UNKNOWN' = 'KNOWN_ADULT',
    start = addDays(today, -90),
  ) {
    const person = await w.person(owner, age);
    const e = await w.engagement(hr, person, {
      kind: 'VOLUNTEER',
      startDate: addDays(today, -400),
    });
    const a = await w.assignment(hr, e.id, { positionId: position, programId, startDate: start });
    return { person, engagement: e.id, assignment: a };
  }

  async function supervise(
    assignmentId: string,
    supervisorPersonId: string,
    dates: { startDate: string; endDate?: string } = { startDate: addDays(today, -30) },
  ): Promise<string> {
    const res = w.ok(
      await w.call(
        hr,
        'post',
        `/assignments/${assignmentId}/supervision`,
        { supervisorPersonId, kind: 'SECONDARY', reason: 'Synthetic supervision', ...dates },
        randomUUID(),
      ),
      201,
    );
    return supervisionCreateResponseSchema.parse(res.body).supervision.id;
  }

  async function views(actor: Actor, person: string, assignmentId: string) {
    const list = supervisionListResponseSchema.parse(
      (await get(actor, `/assignments/${assignmentId}/supervision`)).body,
    );
    const byPerson = personSupervisionResponseSchema.parse(
      (await get(actor, `/people/${person}/supervision`)).body,
    );
    const detail = assignmentSchema.parse((await get(actor, `/assignments/${assignmentId}`)).body);
    const listed = assignmentListResponseSchema
      .parse((await get(actor, `/assignments?pageSize=100`)).body)
      .items.find((i) => i.id === assignmentId);
    const history = personHistoryResponseSchema.parse(
      (await get(actor, `/people/${person}/history?limit=100`)).body,
    );
    return {
      list: list.items,
      byPerson: byPerson.asSupervisee.assignments,
      primary: detail.primarySupervisor,
      listedPrimary: listed?.primarySupervisor ?? null,
      supervisionRevisions: history.items.filter(
        (i) => i.entityType === 'supervision_relationship',
      ),
      text: JSON.stringify([list, byPerson, detail, listed, history]),
    };
  }

  // -------------------------------------------------------------------------
  describe('R7: supervisor-Person visibility', () => {
    it('a supervisor from another program is never named to a program reader; overlapping scopes and organization-wide readers see them', async () => {
      const { person, assignment } = await worker(programB);
      const sup = await worker(programC); // works only in Program C
      // PRIMARY, so `primarySupervisor` would name them.
      w.ok(
        await w.call(
          hr,
          'post',
          `/assignments/${assignment.id}/supervision`,
          {
            supervisorPersonId: sup.person,
            kind: 'PRIMARY',
            startDate: addDays(today, -30),
            reason: 'Synthetic cross-program supervision',
          },
          randomUUID(),
        ),
        201,
      );

      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader B');
      const b = await views(readerB, person, assignment.id);
      expect(b.list).toEqual([]);
      expect(b.byPerson).toEqual([]);
      expect(b.primary).toBeNull();
      expect(b.listedPrimary).toBeNull();
      expect(b.supervisionRevisions).toEqual([]);
      expect(b.text).not.toContain(sup.person);

      // Overlapping scopes: Program B and Program C coverage names them.
      const readerBC = await programActor(
        [
          { role: readerRole, program: programB },
          { role: readerRole, program: programC },
        ],
        'Reader B+C',
      );
      const bc = await views(readerBC, person, assignment.id);
      expect(bc.list.map((r) => r.supervisor.personId)).toEqual([sup.person]);
      expect(bc.primary?.personId).toBe(sup.person);
      expect(bc.listedPrimary?.personId).toBe(sup.person);
      expect(bc.supervisionRevisions.length).toBeGreaterThan(0);

      // Organization-wide: unchanged.
      const org = await views(hr, person, assignment.id);
      expect(org.list.map((r) => r.supervisor.personId)).toEqual([sup.person]);
      expect(org.primary?.personId).toBe(sup.person);
    });

    it('a same-program supervisor is named; the reader’s own Person is always named', async () => {
      const { person, assignment } = await worker(programB);
      const inB = await worker(programB);
      const outside = await worker(programC);
      await supervise(assignment.id, inB.person);
      await supervise(assignment.id, outside.person);
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader B2');
      const names = (await views(readerB, person, assignment.id)).list.map(
        (r) => r.supervisor.personId,
      );
      expect(names).toEqual([inB.person]);
      // The outside supervisor's own account, reading Program B: they see themselves.
      const self = await programActor(
        [{ role: readerRole, program: programB }],
        'Outside Supervisor Reader',
        outside.person,
      );
      const own = (await views(self, person, assignment.id)).list.map((r) => r.supervisor.personId);
      expect(own.sort()).toEqual([inB.person, outside.person].sort());
    });

    it('an age-protected supervisor needs read_minors coverage as well', async () => {
      const { person, assignment } = await worker(programB);
      const young = await worker(programB, 'UNKNOWN');
      await supervise(assignment.id, young.person);
      const plain = await programActor([{ role: readerRole, program: programB }], 'Plain B');
      const plainViews = await views(plain, person, assignment.id);
      expect(plainViews.list).toEqual([]);
      expect(plainViews.text).not.toContain(young.person);
      const minors = await programActor(
        [{ role: minorsReaderRole, program: programB }],
        'Minors B',
      );
      expect(
        (await views(minors, person, assignment.id)).list.map((r) => r.supervisor.personId),
      ).toEqual([young.person]);
    });

    it('an ASSIGNED_PEOPLE supervisor does not see co-supervisors they do not cover', async () => {
      const { person, assignment } = await worker(programB);
      const anchor = await worker(programA);
      const other = await worker(programC);
      await supervise(assignment.id, anchor.person);
      await supervise(assignment.id, other.person);
      const user = await createTestUser(app, { displayName: 'Synthetic Anchor Reader' });
      await prisma.user.update({ where: { id: user.id }, data: { personId: anchor.person } });
      await grantRole(app, user.id, { id: supervisorRole }, 'ASSIGNED_PEOPLE', {
        scopeId: anchor.person,
      });
      const actor = { user, session: await signIn(app, user) };
      const v = await views(actor, person, assignment.id);
      expect(v.list.map((r) => r.supervisor.personId)).toEqual([anchor.person]);
      expect(v.text).not.toContain(other.person);
    });

    it('a program manager cannot end or cancel a relationship whose supervisor is hidden (404, like an unknown id)', async () => {
      const { assignment } = await worker(programB);
      const hidden = await worker(programC);
      const visible = await worker(programB);
      const hiddenId = await supervise(assignment.id, hidden.person);
      const visibleId = await supervise(assignment.id, visible.person);
      const manager = await programActor([{ role: managerRole, program: programB }], 'Manager B');
      const refused = w.problem(
        await w.call(manager, 'post', `/supervision/${hiddenId}/cancel`, {
          version: 1,
          reason: 'Synthetic',
        }),
        404,
        'NOT_FOUND',
      );
      const unknown = w.problem(
        await w.call(manager, 'post', `/supervision/${randomUUID()}/cancel`, {
          version: 1,
          reason: 'Synthetic',
        }),
        404,
        'NOT_FOUND',
      );
      expect(refused.detail).toBe(unknown.detail);
      expect(JSON.stringify(refused)).not.toContain(hidden.person);
      w.ok(
        await w.call(manager, 'post', `/supervision/${visibleId}/cancel`, {
          version: 1,
          reason: 'Synthetic',
        }),
        200,
      );
    });

    it('program oversight lists only Persons a PROGRAM-scoped reader may name', async () => {
      const outsider = await worker(programC);
      const insider = await worker(programB);
      for (const p of [outsider.person, insider.person]) {
        w.ok(
          await w.call(
            hr,
            'post',
            `/organization/programs/${programB}/oversight`,
            { personId: p, role: 'COORDINATOR', startDate: today, reason: 'Synthetic' },
            randomUUID(),
          ),
          201,
        );
      }
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader B3');
      const listed = programOversightListResponseSchema.parse(
        (await get(readerB, `/organization/programs/${programB}/oversight`)).body,
      );
      expect(listed.items.map((o) => o.person.id)).toContain(insider.person);
      expect(JSON.stringify(listed)).not.toContain(outsider.person);
      const full = programOversightListResponseSchema.parse(
        (await get(hr, `/organization/programs/${programB}/oversight`)).body,
      );
      expect(full.items.map((o) => o.person.id)).toEqual(
        expect.arrayContaining([insider.person, outsider.person]),
      );
    });

    it('the asSupervisor list names only supervisees of assignments the reader covers', async () => {
      const sup = await worker(programB);
      const inB = await worker(programB);
      const inC = await worker(programC);
      await supervise(inB.assignment.id, sup.person);
      await supervise(inC.assignment.id, sup.person);
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader B5');
      const body = personSupervisionResponseSchema.parse(
        (await get(readerB, `/people/${sup.person}/supervision`)).body,
      );
      expect(body.asSupervisor.map((r) => r.supervisee.personId)).toEqual([inB.person]);
      expect(JSON.stringify(body)).not.toContain(inC.person);
    });

    it('a replayed create no longer names a supervisor the caller has lost sight of (re-review L3)', async () => {
      const { assignment } = await worker(programB);
      const sup = await worker(programB);
      const manager = await programActor(
        [{ role: managerRole, program: programB }],
        'Manager Replay',
      );
      const key = randomUUID();
      const body = {
        supervisorPersonId: sup.person,
        kind: 'SECONDARY',
        startDate: today,
        reason: 'Synthetic',
      };
      w.ok(
        await w.call(manager, 'post', `/assignments/${assignment.id}/supervision`, body, key),
        201,
      );
      // The supervisor's only Program B assignment moves to Program C.
      w.ok(
        await w.call(hr, 'patch', `/assignments/${sup.assignment.id}`, {
          version: 1,
          programId: programC,
          reason: 'Synthetic move',
        }),
        200,
      );
      const replay = await w.call(
        manager,
        'post',
        `/assignments/${assignment.id}/supervision`,
        body,
        key,
      );
      w.problem(replay, 400, 'VALIDATION_FAILED');
      expect(replay.text).not.toContain(sup.person);
    });

    it('replays of general supervision and oversight no longer name a hidden Person (Batch 2.13, review L1)', async () => {
      // Organization-wide assignments.manage without read_minors.
      const manager = await actorWithPermissions(
        app,
        ['workforce.read', 'assignments.manage'],
        'Synthetic replay manager',
      );
      const reclassify = async (person: string) => {
        const p = w.ok(await w.call(owner, 'get', `/people/${person}`), 200).body as {
          version: number;
        };
        w.ok(
          await w.call(owner, 'post', `/people/${person}/age-classification`, {
            version: p.version,
            ageCategory: 'KNOWN_MINOR',
            reason: 'Synthetic correction',
          }),
          200,
        );
      };

      const supervisee = await worker(programA);
      const sup = await worker(programA);
      const key = randomUUID();
      const body = {
        supervisorPersonId: sup.person,
        kind: 'SECONDARY',
        startDate: today,
        reason: 'Synthetic',
      };
      w.ok(
        await w.call(manager, 'post', `/people/${supervisee.person}/supervision`, body, key),
        201,
      );
      await reclassify(sup.person);
      const replay = await w.call(
        manager,
        'post',
        `/people/${supervisee.person}/supervision`,
        body,
        key,
      );
      w.problem(replay, 400, 'VALIDATION_FAILED');
      expect(replay.text).not.toContain(sup.person);

      const overseer = await worker(programA);
      const oversightKey = randomUUID();
      const oversight = {
        personId: overseer.person,
        role: 'COORDINATOR',
        startDate: today,
        reason: 'Synthetic',
      };
      w.ok(
        await w.call(
          manager,
          'post',
          `/organization/programs/${programA}/oversight`,
          oversight,
          oversightKey,
        ),
        201,
      );
      await reclassify(overseer.person);
      const again = await w.call(
        manager,
        'post',
        `/organization/programs/${programA}/oversight`,
        oversight,
        oversightKey,
      );
      w.problem(again, 400, 'VALIDATION_FAILED');
      expect(again.text).not.toContain(overseer.person);
    });

    it('self-service is unchanged: /me/assignments still names the worker’s supervisors', async () => {
      const { person, assignment } = await worker(programB);
      const sup = await worker(programC);
      await supervise(assignment.id, sup.person);
      const self = await actorWith(app, ['EMPLOYEE'], 'Synthetic Self Worker');
      await prisma.user.update({ where: { id: self.user.id }, data: { personId: person } });
      const mine = myAssignmentsResponseSchema.parse((await get(self, '/me/assignments')).body);
      const item = mine.items.find((i) => i.id === assignment.id);
      expect(item?.supervisors).toHaveLength(1);
      expect(item?.supervisors[0]).toMatchObject({ kind: 'SECONDARY', scope: 'assignment' });
    });

    it('losing coverage of the supervisor removes the name on the next request', async () => {
      const { person, assignment } = await worker(programB);
      const sup = await worker(programB);
      await supervise(assignment.id, sup.person);
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader B4');
      expect((await views(readerB, person, assignment.id)).list).toHaveLength(1);
      // The supervisor's own Program B assignment is transferred to Program C.
      w.ok(
        await w.call(hr, 'patch', `/assignments/${sup.assignment.id}`, {
          version: 1,
          programId: programC,
          reason: 'Synthetic move',
        }),
        200,
      );
      const after = await views(readerB, person, assignment.id);
      expect(after.list).toEqual([]);
      expect(after.text).not.toContain(sup.person);
    });
  });

  // -------------------------------------------------------------------------
  describe('R1: supervision ended before the most recent transfer', () => {
    it('is hidden from the destination program; current relationships and organization-wide history stay', async () => {
      const { person, assignment } = await worker(programA);
      // Supervisors who also work in Program B, so R7 does not hide them.
      const s1 = await worker(programB);
      const s2 = await worker(programB);
      const s3 = await worker(programB);
      const endedEarlier = await supervise(assignment.id, s1.person, {
        startDate: addDays(today, -60),
        endDate: addDays(today, -20),
      });
      const endsToday = await supervise(assignment.id, s2.person, {
        startDate: addDays(today, -10),
        endDate: today,
      });
      const current = await supervise(assignment.id, s3.person);
      w.ok(
        await w.call(hr, 'patch', `/assignments/${assignment.id}`, {
          version: 1,
          programId: programB,
          reason: 'Synthetic transfer',
        }),
        200,
      );
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader R1');
      const v = await views(readerB, person, assignment.id);
      expect(v.list.map((r) => r.id).sort()).toEqual([endsToday, current].sort());
      expect(v.byPerson.map((r) => r.id).sort()).toEqual([endsToday, current].sort());
      expect(v.text).not.toContain(endedEarlier);
      expect(v.text).not.toContain(s1.person);
      // Organization-wide: every relationship, unchanged and undeleted.
      const org = await views(hr, person, assignment.id);
      expect(org.list.map((r) => r.id)).toEqual(
        expect.arrayContaining([endedEarlier, endsToday, current]),
      );
      expect(
        await prisma.supervisionRelationship.count({ where: { assignmentId: assignment.id } }),
      ).toBe(3);
      // A manager in Program B cannot act on the hidden relationship (404).
      const manager = await programActor([{ role: managerRole, program: programB }], 'Manager R1');
      w.problem(
        await w.call(manager, 'post', `/supervision/${endedEarlier}/cancel`, {
          version: 1,
          reason: 'Synthetic',
        }),
        404,
        'NOT_FOUND',
      );
    });

    it('an assignment without transfer history hides every ended relationship from unit scopes (fail closed); without a transfer nothing is hidden', async () => {
      // Never transferred: an ended relationship stays visible.
      const plain = await worker(programB);
      const s = await worker(programB);
      const ended = await supervise(plain.assignment.id, s.person, {
        startDate: addDays(today, -60),
        endDate: addDays(today, -20),
      });
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader R1b');
      expect(
        (await views(readerB, plain.person, plain.assignment.id)).list.map((r) => r.id),
      ).toContain(ended);

      // An assignment written without revisions (direct SQL): the history cannot support the
      // cutoff, so ended relationships are hidden; the current one stays.
      const legacy = await worker(programB);
      const raw = await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
        VALUES (gen_random_uuid(), ${legacy.engagement}::uuid, ${legacy.person}::uuid,
                ${position}::uuid, ${programB}::uuid, ${addDays(today, -80)}::date, now())
        RETURNING id`;
      const legacyId = raw[0]!.id;
      const s2 = await worker(programB);
      await prisma.$executeRaw`
        INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date, end_date)
        VALUES (gen_random_uuid(), ${s.person}::uuid, ${legacyId}::uuid, 'SECONDARY',
                ${addDays(today, -60)}::date, ${addDays(today, -20)}::date),
               (gen_random_uuid(), ${s2.person}::uuid, ${legacyId}::uuid, 'SECONDARY',
                ${addDays(today, -10)}::date, NULL)`;
      const listed = supervisionListResponseSchema.parse(
        (await get(readerB, `/assignments/${legacyId}/supervision`)).body,
      );
      expect(listed.items.map((r) => r.supervisor.personId)).toEqual([s2.person]);
      const org = supervisionListResponseSchema.parse(
        (await get(hr, `/assignments/${legacyId}/supervision`)).body,
      );
      expect(org.items).toHaveLength(2);
    });

    it('the database refuses a program change without its transfer revision', async () => {
      const { assignment } = await worker(programA);
      await expect(
        prisma.$executeRaw`UPDATE assignments SET program_id = ${programB}::uuid WHERE id = ${assignment.id}::uuid`,
      ).rejects.toThrow(/program changes only with its transfer revision/);
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: assignment.id } });
      expect(row.programId).toBe(programA);
      // Through the API (with its revision) it works.
      w.ok(
        await w.call(hr, 'patch', `/assignments/${assignment.id}`, {
          version: 1,
          programId: programB,
          reason: 'Synthetic transfer',
        }),
        200,
      );
    });

    it('a history that does not record the current program is not trusted (re-review L1)', async () => {
      const readerB = await programActor([{ role: readerRole, program: programB }], 'Reader L1');
      const legacy = await worker(programB);
      const s = await worker(programB);
      // (a) Created in A, moved to B outside the history, later corrected in B.
      // (b) Transferred into B, moved back to A outside the history, later corrected in A.
      const cases = [
        {
          program: programB,
          revisions: [
            ['created', programA],
            ['corrected', programB],
          ],
        },
        {
          program: programA,
          revisions: [
            ['created', programA],
            ['transferred', programB],
            ['corrected', programA],
          ],
        },
      ] as const;
      const readerAB = await programActor(
        [
          { role: readerRole, program: programA },
          { role: readerRole, program: programB },
        ],
        'Reader L1 A+B',
      );
      for (const c of cases) {
        const raw = await prisma.$queryRaw<{ id: string }[]>`
          INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
          VALUES (gen_random_uuid(), ${legacy.engagement}::uuid, ${legacy.person}::uuid,
                  ${position}::uuid, ${c.program}::uuid, ${addDays(today, -80)}::date, now())
          RETURNING id`;
        const id = raw[0]!.id;
        let n = 0;
        for (const [kind, program] of c.revisions) {
          n += 1;
          await prisma.$executeRaw`
            INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                             change_kind, snapshot, subject_age_protected, recorded_at)
            VALUES (gen_random_uuid(), 'assignment', ${id}::uuid, ${legacy.person}::uuid, ${program}::uuid,
                    ${n}, ${kind}, '{}'::jsonb, false, now() - (${10 - n} || ' days')::interval)`;
        }
        await prisma.$executeRaw`
          INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date, end_date)
          VALUES (gen_random_uuid(), ${s.person}::uuid, ${id}::uuid, 'SECONDARY',
                  ${addDays(today, -60)}::date, ${addDays(today, -20)}::date)`;
        const actor = c.program === programB ? readerB : readerAB;
        const listed = supervisionListResponseSchema.parse(
          (await get(actor, `/assignments/${id}/supervision`)).body,
        );
        expect(listed.items).toEqual([]);
        expect(
          supervisionListResponseSchema.parse(
            (await get(hr, `/assignments/${id}/supervision`)).body,
          ).items,
        ).toHaveLength(1);
      }
    });

    it('the trigger accepts a program change committed with its transfer revision (any path)', async () => {
      const { person, assignment } = await worker(programA);
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE assignments SET program_id = ${programB}::uuid WHERE id = ${assignment.id}::uuid`;
        await tx.$executeRaw`
          INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                           change_kind, snapshot, subject_age_protected)
          VALUES (gen_random_uuid(), 'assignment', ${assignment.id}::uuid, ${person}::uuid, ${programB}::uuid,
                  (SELECT max(revision) + 1 FROM workforce_revisions
                   WHERE entity_type = 'assignment' AND entity_id = ${assignment.id}::uuid),
                  'transferred', '{}'::jsonb, false)`;
      });
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: assignment.id } });
      expect(row.programId).toBe(programB);
    });

    it('race: list reads during an in-flight transfer see the before or the after state, never a mix', async () => {
      const { person, assignment } = await worker(programA);
      const s1 = await worker(programB);
      const ended = await supervise(assignment.id, s1.person, {
        startDate: addDays(today, -60),
        endDate: addDays(today, -20),
      });
      const readerAB = await programActor(
        [
          { role: readerRole, program: programA },
          { role: readerRole, program: programB },
        ],
        'Reader A+B',
      );
      // Before: in Program A, never transferred: the ended relationship is listed.
      expect(
        supervisionListResponseSchema
          .parse((await get(readerAB, `/assignments/${assignment.id}/supervision`)).body)
          .items.map((r) => r.id),
      ).toEqual([ended]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let ready!: () => void;
      const started = new Promise<void>((resolve) => (ready = resolve));
      const holding = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM assignments WHERE id = ${assignment.id}::uuid FOR UPDATE`;
          ready();
          await gate;
        },
        { timeout: 20_000 },
      );
      await started;
      const moving = w
        .call(hr, 'patch', `/assignments/${assignment.id}`, {
          version: 1,
          programId: programB,
          reason: 'Synthetic transfer',
        })
        .then((r) => r);
      const during = Array.from({ length: 4 }, () =>
        w.call(readerAB, 'get', `/assignments/${assignment.id}/supervision`).then((r) => r),
      );
      const duringResults = await Promise.all(during);
      release();
      await holding;
      w.ok(await moving, 200);
      for (const res of duringResults) {
        // Not yet committed: the before state, complete.
        expect(
          supervisionListResponseSchema.parse(w.ok(res, 200).body).items.map((r) => r.id),
        ).toEqual([ended]);
      }
      const after = supervisionListResponseSchema.parse(
        (await get(readerAB, `/assignments/${assignment.id}/supervision`)).body,
      );
      expect(after.items).toEqual([]);
      expect(JSON.stringify(await views(readerAB, person, assignment.id))).not.toContain(ended);
    });
  });
});
