import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { ScopeType } from '@iok/contracts';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './access.js';
import { createTestUser, signIn } from './identity.js';
import { addDays, workClient } from './work.js';

/**
 * The deterministic synthetic world of TEST-AND-ACCEPTANCE-PLAN §2, for the Batch 2.8 scope
 * suites (synthetic data only, built through the real API except role fixtures). Dates are
 * relative to `today` (America/Toronto).
 *
 * People (all adults unless stated):
 * - T: EMPLOYMENT → Teacher @ School (`tSchool`) + Weekend Teacher @ Weekend (`tWeekend`);
 *   TEMPORARY_PAID → SUPPLY_POOL Teacher @ School (`tSupply`); VOLUNTEER → Helper @ Masjid
 *   (`tMasjid`).
 * - I: EMPLOYMENT → Imam @ Masjid.
 * - V: VOLUNTEER → Helper @ Weekend and Helper @ Masjid; no account; generally supervised by S.
 * - M: KNOWN_MINOR, VOLUNTEER @ Weekend. U: UNKNOWN age, VOLUNTEER @ Masjid.
 * - S: EMPLOYMENT → Teacher @ Weekend; supervises T's Weekend assignment and V generally.
 * - C: EMPLOYMENT @ School; COORDINATOR of School (designation only, no PROGRAM grant).
 * - X: former staff: engagement and School assignment ended yesterday.
 * - F: an upcoming School assignment (starts in 10 days).
 */
export interface ScopedWorld {
  today: string;
  programs: { school: string; weekend: string; masjid: string };
  positions: { teacher: string; weekendTeacher: string; imam: string; helper: string };
  people: Record<'T' | 'I' | 'V' | 'M' | 'U' | 'S' | 'C' | 'X' | 'F', string>;
  assignments: {
    tSchool: string;
    tWeekend: string;
    tSupply: string;
    tMasjid: string;
    iMasjid: string;
    vWeekend: string;
    vMasjid: string;
    mWeekend: string;
    uMasjid: string;
    sWeekend: string;
    cSchool: string;
    xSchool: string;
    fSchool: string;
  };
  engagements: { tEmployment: string; tTemporary: string; tVolunteer: string };
  supervision: { sOfTWeekend: string; sOfV: string };
  actors: {
    owner: Actor;
    admin: Actor;
    payroll: Actor;
    hr: Actor;
    safeguarding: Actor;
    schoolManager: Actor;
    weekendManager: Actor;
    masjidManager: Actor;
    weekendSafeguarding: Actor;
    supervisorS: Actor;
    coordinatorC: Actor;
    unlinked: Actor;
  };
  roles: { programManager: string; supervisor: string };
}

/** A custom role holding `permissions`, grantable at `scopes`. */
export async function customRole(
  app: INestApplication,
  name: string,
  permissions: readonly string[],
  scopes: readonly ScopeType[],
): Promise<string> {
  const prisma = app.get(PrismaService);
  const role = await prisma.role.create({
    data: {
      name: `${name} ${randomUUID().slice(0, 8)}`,
      kind: 'CUSTOM',
      grantableScopes: [...scopes],
      permissions: { create: permissions.map((permissionKey) => ({ permissionKey })) },
    },
    select: { id: true },
  });
  return role.id;
}

/**
 * A signed-in account holding `roleId` at a unit scope (fixture insert; the database trigger
 * still validates the anchor). For ASSIGNED_PEOPLE the account is linked to `linkTo` first.
 */
export async function scopedActor(
  app: INestApplication,
  displayName: string,
  roleId: string,
  scopeType: 'PROGRAM' | 'ASSIGNED_PEOPLE',
  scopeId: string,
  linkTo: string | null = null,
): Promise<Actor> {
  const prisma = app.get(PrismaService);
  const user = await createTestUser(app, { displayName });
  if (linkTo) await fixtureLink(prisma, user.id, linkTo);
  await grantRole(app, user.id, { id: roleId }, scopeType, { scopeId });
  return { user, session: await signIn(app, user) };
}

export async function buildScopedWorld(app: INestApplication, today: string): Promise<ScopedWorld> {
  const prisma = app.get(PrismaService);
  const w = workClient(app);
  const past = addDays(today, -200);
  const owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
  const admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
  const payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
  const hr = await actorWithPermissions(
    app,
    ['workforce.read', 'workforce.manage', 'workforce.read_protected', 'assignments.manage'],
    'Synthetic HR Officer',
  );
  const safeguarding = await actorWithPermissions(
    app,
    ['workforce.read', 'workforce.manage', 'workforce.read_minors', 'assignments.manage'],
    'Synthetic Safeguarding Officer',
  );
  const programs = {
    school: await w.program(owner, `P-School ${w.letters()}`),
    weekend: await w.program(owner, `P-Weekend ${w.letters()}`),
    masjid: await w.program(owner, `P-Masjid ${w.letters()}`),
  };
  const positions = {
    teacher: await w.position(owner, `Teacher ${w.letters()}`),
    weekendTeacher: await w.position(owner, `Weekend Teacher ${w.letters()}`),
    imam: await w.position(owner, `Imam ${w.letters()}`),
    helper: await w.position(owner, `Volunteer Helper ${w.letters()}`),
  };
  const people = {
    T: await w.person(owner),
    I: await w.person(owner),
    V: await w.person(owner),
    M: await w.person(owner, 'KNOWN_MINOR'),
    U: await w.person(owner, 'UNKNOWN'),
    S: await w.person(owner),
    C: await w.person(owner),
    X: await w.person(owner),
    F: await w.person(owner),
  };
  const engage = async (person: string, kind: string, startDate = past) =>
    (await w.engagement(safeguarding, person, { kind, startDate })).id;
  const assign = async (
    engagement: string,
    positionId: string,
    programId: string,
    extra: Record<string, unknown> = {},
  ) =>
    (
      await w.assignment(safeguarding, engagement, {
        positionId,
        programId,
        startDate: past,
        ...extra,
      })
    ).id;

  const tEmployment = await engage(people.T, 'EMPLOYMENT');
  const tTemporary = await engage(people.T, 'TEMPORARY_PAID');
  const tVolunteer = await engage(people.T, 'VOLUNTEER');
  const iEmployment = await engage(people.I, 'EMPLOYMENT');
  const vVolunteer = await engage(people.V, 'VOLUNTEER');
  const mVolunteer = await engage(people.M, 'VOLUNTEER');
  const uVolunteer = await engage(people.U, 'VOLUNTEER');
  const sEmployment = await engage(people.S, 'EMPLOYMENT');
  const cEmployment = await engage(people.C, 'EMPLOYMENT');
  const xEmployment = await engage(people.X, 'EMPLOYMENT');
  const fEmployment = await engage(people.F, 'EMPLOYMENT');
  const assignments = {
    tSchool: await assign(tEmployment, positions.teacher, programs.school),
    tWeekend: await assign(tEmployment, positions.weekendTeacher, programs.weekend),
    tSupply: await assign(tTemporary, positions.teacher, programs.school, { kind: 'SUPPLY_POOL' }),
    tMasjid: await assign(tVolunteer, positions.helper, programs.masjid),
    iMasjid: await assign(iEmployment, positions.imam, programs.masjid),
    vWeekend: await assign(vVolunteer, positions.helper, programs.weekend),
    vMasjid: await assign(vVolunteer, positions.helper, programs.masjid),
    mWeekend: await assign(mVolunteer, positions.helper, programs.weekend),
    uMasjid: await assign(uVolunteer, positions.helper, programs.masjid),
    sWeekend: await assign(sEmployment, positions.teacher, programs.weekend),
    cSchool: await assign(cEmployment, positions.teacher, programs.school),
    xSchool: await assign(xEmployment, positions.teacher, programs.school, {
      endDate: addDays(today, -1),
    }),
    fSchool: await assign(fEmployment, positions.teacher, programs.school, {
      startDate: addDays(today, 10),
    }),
  };
  // X's engagement ends with the assignment (former staff).
  const xVersion = (await prisma.engagement.findUniqueOrThrow({ where: { id: xEmployment } }))
    .version;
  w.ok(
    await w.call(safeguarding, 'post', `/engagements/${xEmployment}/end`, {
      version: xVersion,
      endDate: addDays(today, -1),
      endReasonCategory: 'COMPLETED',
      reason: 'Left (synthetic)',
    }),
    200,
  );
  const sOfTWeekend = (
    w.ok(
      await w.call(
        admin,
        'post',
        `/assignments/${assignments.tWeekend}/supervision`,
        { supervisorPersonId: people.S, kind: 'PRIMARY', startDate: past },
        randomUUID(),
      ),
      201,
    ).body as { supervision: { id: string } }
  ).supervision.id;
  const sOfV = (
    w.ok(
      await w.call(
        admin,
        'post',
        `/people/${people.V}/supervision`,
        {
          supervisorPersonId: people.S,
          kind: 'PRIMARY',
          startDate: past,
          reason: 'General supervision (synthetic)',
        },
        randomUUID(),
      ),
      201,
    ).body as { supervision: { id: string } }
  ).supervision.id;
  w.ok(
    await w.call(admin, 'post', `/organization/programs/${programs.school}/oversight`, {
      personId: people.C,
      role: 'COORDINATOR',
      startDate: past,
      reason: 'Coordinator (synthetic)',
    }),
    201,
  );

  const programManager = await customRole(
    app,
    'Program Manager',
    ['workforce.read', 'assignments.manage'],
    ['PROGRAM'],
  );
  const programSafeguarding = await customRole(
    app,
    'Program Safeguarding',
    ['workforce.read', 'workforce.read_minors', 'workforce.read_protected'],
    ['PROGRAM'],
  );
  const supervisorRole = await customRole(
    app,
    'Supervisor',
    ['workforce.read'],
    ['ASSIGNED_PEOPLE'],
  );
  const coordinatorC = await actorWith(app, ['EMPLOYEE'], 'Synthetic Coordinator');
  await fixtureLink(prisma, coordinatorC.user.id, people.C);
  return {
    today,
    programs,
    positions,
    people,
    assignments,
    engagements: { tEmployment, tTemporary, tVolunteer },
    supervision: { sOfTWeekend, sOfV },
    actors: {
      owner,
      admin,
      payroll,
      hr,
      safeguarding,
      schoolManager: await scopedActor(
        app,
        'Synthetic School Manager',
        programManager,
        'PROGRAM',
        programs.school,
      ),
      weekendManager: await scopedActor(
        app,
        'Synthetic Weekend Manager',
        programManager,
        'PROGRAM',
        programs.weekend,
      ),
      masjidManager: await scopedActor(
        app,
        'Synthetic Masjid Manager',
        programManager,
        'PROGRAM',
        programs.masjid,
      ),
      weekendSafeguarding: await scopedActor(
        app,
        'Synthetic Weekend Safeguarding',
        programSafeguarding,
        'PROGRAM',
        programs.weekend,
      ),
      supervisorS: await scopedActor(
        app,
        'Synthetic Supervisor S',
        supervisorRole,
        'ASSIGNED_PEOPLE',
        people.S,
        people.S,
      ),
      coordinatorC,
      unlinked: await actorWith(app, ['EMPLOYEE'], 'Synthetic Unlinked Account'),
    },
    roles: { programManager, supervisor: supervisorRole },
  };
}

/**
 * Fixture link or unlink of an account (direct update), recorded exactly as the API records it:
 * the `workforce.account.linked` / `.unlinked` audit event with `details.userId` and
 * `details.personId` in the same transaction. D3 reads that history (self-links.ts) and fails
 * closed on a link with no record, so fixtures must leave the same state the API would.
 */
export async function fixtureLink(
  prisma: PrismaService,
  userId: string,
  personId: string,
  operation: 'link' | 'unlink' = 'link',
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { personId: operation === 'link' ? personId : null },
    });
    await tx.$executeRaw`
      INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source,
        subject_type, subject_id, details)
      VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture',
        ${operation === 'link' ? 'workforce.account.linked' : 'workforce.account.unlinked'},
        'SUCCESS', 'SEED', 'person', ${personId},
        ${JSON.stringify({ operation, userId, personId })}::jsonb)`;
  });
}
