import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  classificationReportSchema,
  eligibilityRequirementSchema,
  type PublicationPreview,
  publicationPreviewSchema,
  publicationSchema,
  schedulingEligibilitySchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { movePreviewToken, scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.4A: eligibility enforcement for scheduling (refinements R3, R11; Decisions
 * S13, S28, S34, S35, S43) against the real API and PostgreSQL 17, synthetic data only.
 *
 * Activation is global and one-way, so this suite runs in its **own scratch database** (the
 * shared test database is never activated). The first half runs before activation (display
 * only, `NOT_ACTIVE`), the second after it (tiers enforced).
 */
describe('eligibility enforcement (PostgreSQL, scratch database)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let w: ScopedWorld;
  let owner: Actor;
  let admin: Actor;
  let position: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  let day = 10;
  const nextDay = () => d((day += 1));

  /** A fresh program with one adult EMPLOYMENT assignment in it (requirements stay local). */
  async function setup() {
    const program = await s.program(owner, `Synthetic Elig ${s.letters()}`);
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assignment = (
      await s.assignment(owner, e.id, {
        positionId: position,
        programId: program,
        startDate: d(-30),
      })
    ).id;
    return { program, person, engagement: e.id, assignment };
  }

  async function qualificationType(requiresExpiry = false): Promise<string> {
    return (
      s.ok(
        await s.call(owner, 'post', '/organization/qualification-types', {
          name: `Synthetic check ${s.letters()}`,
          requiresExpiry,
        }),
        201,
      ).body as { id: string }
    ).id;
  }

  async function requirement(
    typeId: string,
    programId: string,
    enforcement: 'BLOCKING' | 'ADVISORY',
  ) {
    return eligibilityRequirementSchema.parse(
      s.ok(
        await s.call(owner, 'post', '/organization/eligibility-requirements', {
          qualificationTypeId: typeId,
          programId,
          startDate: d(-60),
          enforcement,
        }),
        201,
      ).body,
    );
  }

  /** Records (admin) and optionally verifies (owner) a qualification; returns its id. */
  async function qualification(
    person: string,
    typeId: string,
    opts: {
      expiresOn?: string;
      verify?: 'VERIFIED' | 'REVOKED' | null;
      /** Batch 3.8C (D-4): a recorded issue date by default; `null` records none. */
      issuedOn?: string | null;
    } = {},
  ): Promise<string> {
    const issuedOn = opts.issuedOn === undefined ? d(-365) : opts.issuedOn;
    const q = s.ok(
      await s.call(admin, 'post', `/people/${person}/qualifications`, {
        qualificationTypeId: typeId,
        ...(issuedOn ? { issuedOn } : {}),
        ...(opts.expiresOn ? { expiresOn: opts.expiresOn } : {}),
      }),
      201,
    ).body as { id: string; version: number };
    const decide = async (decision: 'VERIFIED' | 'REVOKED') =>
      s.ok(
        await s.call(owner, 'post', `/qualifications/${q.id}/verifications`, {
          qualificationVersion: q.version,
          decision,
          method: 'ORIGINAL_SIGHTED',
          ...(decision === 'REVOKED' ? { note: 'Synthetic revocation' } : {}),
        }),
        201,
      );
    if (opts.verify === undefined || opts.verify === 'VERIFIED') await decide('VERIFIED');
    if (opts.verify === 'REVOKED') {
      await decide('VERIFIED');
      await decide('REVOKED');
    }
    return q.id;
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '10:00', extra = {}) =>
    s.duty(owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      ...extra,
    });

  const preview = async (programId: string, date: string): Promise<PublicationPreview> =>
    publicationPreviewSchema.parse(
      s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/publications/preview?programId=${programId}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );

  const ACK_REASON = 'Synthetic: the coordinator reviewed the qualification gap';
  const publish = (
    programId: string,
    date: string,
    acknowledgeWarnings?: string[],
    eligibilityAcknowledgementReason: string | null = ACK_REASON,
  ) =>
    withPreviewToken(
      s,
      owner,
      ackUndeliverable({
        programId,
        from: date,
        to: date,
        ...(acknowledgeWarnings ? { acknowledgeWarnings } : {}),
        ...(acknowledgeWarnings && eligibilityAcknowledgementReason
          ? { eligibilityAcknowledgementReason }
          : {}),
      }),
    ).then((body) => s.call(owner, 'post', '/schedules/publications', body, randomUUID()));

  const body = (res: { text: string }) =>
    JSON.parse(res.text) as {
      code: string;
      publicationProblems?: { code: string; subjectId: string; requirementId?: string }[];
      publicationWarnings?: { code: string; subjectIds: string[] }[];
      eligibilityFindings?: Record<string, unknown>[];
      activationCounts?: { blockedPublishedDuties: number; blockedWorkingDuties: number };
    };

  const snapshot = async (occurrenceId: string) =>
    (
      await prisma.$queryRaw<{ s: Record<string, unknown> }[]>`
        SELECT eligibility_snapshot AS s FROM schedule_publication_items
        WHERE subject_id = ${occurrenceId}::uuid ORDER BY subject_revision DESC LIMIT 1`
    )[0]?.s;

  const state = async (actor: Actor) =>
    schedulingEligibilitySchema.parse(
      s.ok(await s.call(actor, 'get', '/organization/scheduling-eligibility'), 200).body,
    );

  /** Inserts a requirement as UNCLASSIFIED (only the migration may: the guard is bypassed). */
  async function legacyRequirement(typeId: string, programId: string): Promise<string> {
    const id = randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'ALTER TABLE eligibility_requirements DISABLE TRIGGER eligibility_requirements_enforcement_guard',
      );
      await tx.$executeRaw`
        INSERT INTO eligibility_requirements (id, qualification_type_id, program_id, start_date,
          enforcement, updated_at)
        VALUES (${id}::uuid, ${typeId}::uuid, ${programId}::uuid, ${d(-60)}::date,
                'UNCLASSIFIED', now())`;
      await tx.$executeRawUnsafe(
        'ALTER TABLE eligibility_requirements ENABLE TRIGGER eligibility_requirements_enforcement_guard',
      );
    });
    return id;
  }

  /** An account holding `roleId` at organization scope. */
  async function scopedActorOrg(roleId: string): Promise<Actor> {
    const user = await createTestUser(app, { displayName: 'Synthetic Org Reader' });
    await grantRole(app, user.id, { id: roleId }, 'ORGANIZATION', {});
    return { user, session: await signIn(app, user) };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('eligibility');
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
    w = await buildScopedWorld(app, today);
    owner = w.actors.owner;
    admin = w.actors.admin;
    position = await s.position(owner, `Teacher ${s.letters()}`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  describe('before activation (R11.4: displayed, never enforced)', () => {
    it('requires an explicit BLOCKING or ADVISORY classification on new requirements (R11.5)', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const base = { qualificationTypeId: typeId, programId: program, startDate: d(-60) };
      s.problem(
        await s.call(owner, 'post', '/organization/eligibility-requirements', base),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/organization/eligibility-requirements', {
          ...base,
          enforcement: 'UNCLASSIFIED',
        }),
        400,
        'VALIDATION_FAILED',
      );
      const r = await requirement(typeId, program, 'BLOCKING');
      expect(r.enforcement).toBe('BLOCKING');
      // The database refuses UNCLASSIFIED on any new row or as a change target.
      await expect(
        prisma.$executeRaw`UPDATE eligibility_requirements SET enforcement = 'UNCLASSIFIED'
                           WHERE id = ${r.id}::uuid`,
      ).rejects.toThrow(/UNCLASSIFIED is set only/);
    });

    it('classification authority (S43): upgrades with organization.manage, downgrades only by the Owner; audited', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const r = await requirement(typeId, program, 'ADVISORY');
      const classify = (actor: Actor, version: number, enforcement: string) =>
        s.call(actor, 'post', `/organization/eligibility-requirements/${r.id}/classify`, {
          version,
          enforcement,
          reason: 'Synthetic classification',
        });
      s.problem(await classify(admin, 1, 'ADVISORY'), 409, 'CONFLICT');
      s.problem(await classify(admin, 9, 'BLOCKING'), 409, 'CONFLICT');
      s.problem(await classify(admin, 1, 'UNCLASSIFIED'), 400, 'VALIDATION_FAILED');
      const up = eligibilityRequirementSchema.parse(
        s.ok(await classify(admin, 1, 'BLOCKING'), 200).body,
      );
      expect(up).toMatchObject({ enforcement: 'BLOCKING', version: 2 });
      s.problem(await classify(admin, 2, 'ADVISORY'), 403, 'FORBIDDEN');
      const denied = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'access.denied', actorUserId: admin.user.id },
        orderBy: { occurredAt: 'desc' },
      });
      expect(denied.details).toMatchObject({ where: 'eligibility:downgrade' });
      const down = eligibilityRequirementSchema.parse(
        s.ok(await classify(owner, 2, 'ADVISORY'), 200).body,
      );
      expect(down).toMatchObject({ enforcement: 'ADVISORY', version: 3 });
      const events = await prisma.auditEvent.findMany({
        where: { action: 'organization.eligibility_requirement.classified', subjectId: r.id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(events.map((e) => e.details)).toEqual([
        { from: 'ADVISORY', to: 'BLOCKING' },
        { from: 'BLOCKING', to: 'ADVISORY' },
      ]);
    });

    it('security review H1: ending a BLOCKING requirement needs the Owner (no end-and-recreate downgrade)', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const blocking = await requirement(typeId, program, 'BLOCKING');
      const end = (actor: Actor, version: number) =>
        s.call(actor, 'post', `/organization/eligibility-requirements/${blocking.id}/end`, {
          version,
          endDate: d(-1),
          reason: 'Synthetic end',
        });
      s.problem(await end(admin, blocking.version), 403, 'FORBIDDEN');
      const denied = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'access.denied', actorUserId: admin.user.id },
        orderBy: { occurredAt: 'desc' },
      });
      expect(denied.details).toMatchObject({ where: 'eligibility:end_blocking' });
      s.ok(await end(owner, blocking.version), 200);
      // An ADVISORY requirement is ended with ordinary organization management.
      const other = await qualificationType();
      const advisory = await requirement(other, program, 'ADVISORY');
      s.ok(
        await s.call(admin, 'post', `/organization/eligibility-requirements/${advisory.id}/end`, {
          version: advisory.version,
          endDate: d(-1),
          reason: 'Synthetic end',
        }),
        200,
      );
    });

    it('security review M3/M4/L5: counts only for qualification readers; pending counts only for the Owner; no SELF access', async () => {
      const orgReaderRole = await customRole(
        app,
        'Org reader',
        ['organization.read'],
        ['ORGANIZATION'],
      );
      const orgReader = await scopedActorOrg(orgReaderRole);
      const withheld = classificationReportSchema.parse(
        s.ok(
          await s.call(
            orgReader,
            'get',
            '/organization/eligibility-requirements/classification-report',
          ),
          200,
        ).body,
      );
      expect(withheld.countsWithheld).toBe(true);
      expect(
        withheld.items.every((i) => i.unmetToday === null && i.applicableAssignments === null),
      ).toBe(true);
      const full = classificationReportSchema.parse(
        s.ok(
          await s.call(
            owner,
            'get',
            '/organization/eligibility-requirements/classification-report',
          ),
          200,
        ).body,
      );
      expect(full.countsWithheld).toBe(false);
      expect((await state(admin)).pendingCounts).toBeNull();
      expect((await state(owner)).pendingCounts).not.toBeNull();
      // An employee holding only SELF schedules.read is refused.
      const employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
      s.problem(
        await s.call(employee, 'get', '/organization/scheduling-eligibility'),
        403,
        'FORBIDDEN',
      );
    });

    it('displays unmet requirements but never blocks; records NOT_ACTIVE and a snapshot (R11.4, S28)', async () => {
      const typeId = await qualificationType();
      const { program, assignment } = await setup();
      const r = await requirement(typeId, program, 'BLOCKING');
      const date = nextDay();
      const x = await duty(assignment, date);
      const pv = await preview(program, date);
      expect(pv.eligibilityEnforcement).toBe('NOT_ACTIVE');
      expect(pv.blocking).toEqual([]);
      expect(pv.eligibility).toEqual([
        {
          occurrenceId: x.id,
          assignmentId: assignment,
          requirementId: r.id,
          qualificationTypeName: r.qualificationType.name,
          enforcement: 'BLOCKING',
          outcome: 'UNMET',
        },
      ]);
      const pub = publicationSchema.parse(s.ok(await publish(program, date), 201).body);
      expect(pub.eligibilityEnforcement).toBe('NOT_ACTIVE');
      expect(await snapshot(x.id)).toMatchObject({
        enforcement: 'NOT_ACTIVE',
        evaluatedOn: date,
        requirements: [{ requirementId: r.id, enforcement: 'BLOCKING', state: 'MISSING' }],
      });
    });

    it('a one-off duty for an ineligible holder is created normally before activation', async () => {
      const typeId = await qualificationType();
      const { program, assignment } = await setup();
      await requirement(typeId, program, 'BLOCKING');
      await duty(assignment, nextDay());
    });

    it('reports counts only (preflight, R11.3) and the route is not taken by GET /:id', async () => {
      const typeId = await qualificationType();
      const { program, assignment, person } = await setup();
      const r = await requirement(typeId, program, 'BLOCKING');
      const date = nextDay();
      await duty(assignment, date);
      const published = await duty(assignment, addDays(date, 1));
      s.ok(await publish(program, addDays(date, 1)), 201);
      const report = classificationReportSchema.parse(
        s.ok(
          await s.call(
            owner,
            'get',
            '/organization/eligibility-requirements/classification-report',
          ),
          200,
        ).body,
      );
      expect(report.items.find((i) => i.requirementId === r.id)).toMatchObject({
        enforcement: 'BLOCKING',
        applicableAssignments: 1,
        unmetToday: 1,
        unmetFutureDuties: 2,
        blockedIfBlocking: 1,
      });
      expect(JSON.stringify(report)).not.toContain(person);
      expect(JSON.stringify(report)).not.toContain(published.id);
      const counts = async () =>
        classificationReportSchema
          .parse(
            s.ok(
              await s.call(
                owner,
                'get',
                '/organization/eligibility-requirements/classification-report',
              ),
              200,
            ).body,
          )
          .items.find((i) => i.requirementId === r.id);
      // A revoked or unverified qualification is still unmet (UNVERIFIED never meets it).
      await qualification(person, typeId, { verify: 'REVOKED' });
      await qualification(person, typeId, { verify: null });
      expect(await counts()).toMatchObject({
        unmetToday: 1,
        unmetFutureDuties: 2,
        blockedIfBlocking: 1,
      });
      // A verified qualification fixes all of them.
      await qualification(person, typeId);
      const after = classificationReportSchema.parse(
        s.ok(
          await s.call(
            owner,
            'get',
            '/organization/eligibility-requirements/classification-report',
          ),
          200,
        ).body,
      );
      expect(after.items.find((i) => i.requirementId === r.id)).toMatchObject({
        unmetToday: 0,
        unmetFutureDuties: 0,
        blockedIfBlocking: 0,
      });
    });
  });

  describe('activation (R11.3 step 6; S43)', () => {
    it('is refused while unclassified, with stale counts, or without Owner authority; then one-way', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const legacy = await legacyRequirement(typeId, program);
      const pending = await state(owner);
      expect(pending).toMatchObject({ state: 'NOT_ACTIVE' });
      expect(pending.unclassified).toBeGreaterThanOrEqual(1);
      expect(pending.pendingCounts).not.toBeNull();
      // A program schedule reader sees the state but never the organization-wide counts.
      const readerRole = await customRole(app, 'Reader', ['schedules.read'], ['PROGRAM']);
      const reader = await scopedActor(app, 'Synthetic Reader', readerRole, 'PROGRAM', program);
      expect(await state(reader)).toMatchObject({ state: 'NOT_ACTIVE', pendingCounts: null });
      const activate = (actor: Actor, counts: object) =>
        s.call(actor, 'post', '/organization/scheduling-eligibility/activate', {
          reason: 'Synthetic activation',
          confirmation: 'ENFORCE ELIGIBILITY',
          expectedBlockedDuties: counts,
        });
      s.problem(
        await activate(owner, pending.pendingCounts as object),
        409,
        'CLASSIFICATION_INCOMPLETE',
      );
      // Classify every unclassified requirement (this suite's legacy rows).
      const unclassified = await prisma.eligibilityRequirement.findMany({
        where: { enforcement: 'UNCLASSIFIED' },
      });
      expect(unclassified.map((u) => u.id)).toContain(legacy);
      for (const u of unclassified) {
        s.ok(
          await s.call(owner, 'post', `/organization/eligibility-requirements/${u.id}/classify`, {
            version: u.version,
            enforcement: 'BLOCKING',
            reason: 'Synthetic: IOK decided',
          }),
          200,
        );
      }
      const ready = await state(owner);
      expect(ready.unclassified).toBe(0);
      const counts = ready.pendingCounts as {
        blockedPublishedDuties: number;
        blockedWorkingDuties: number;
      };
      s.problem(await activate(admin, counts), 403, 'FORBIDDEN');
      const stale = await activate(owner, {
        ...counts,
        blockedWorkingDuties: counts.blockedWorkingDuties + 1,
      });
      s.problem(stale, 409, 'ACTIVATION_COUNTS_CHANGED');
      expect(body(stale).activationCounts).toEqual(counts);
      s.problem(
        await s.call(owner, 'post', '/organization/scheduling-eligibility/activate', {
          reason: 'x',
          confirmation: 'enforce',
          expectedBlockedDuties: counts,
        }),
        400,
        'VALIDATION_FAILED',
      );
      // Batch 3.8C (D-4): a qualification that a BLOCKING requirement relies on, with no issue
      // date, refuses activation with the records to correct; nothing is changed automatically.
      const undated = { person: await s.person(owner) };
      const ue = await s.engagement(owner, undated.person, {
        kind: 'EMPLOYMENT',
        startDate: d(-30),
      });
      await s.assignment(owner, ue.id, {
        positionId: position,
        programId: program,
        startDate: d(-30),
      });
      const undatedQ = await qualification(undated.person, typeId, {
        issuedOn: null,
        verify: null,
      });
      const before = await prisma.personQualification.findUniqueOrThrow({
        where: { id: undatedQ },
      });
      const settingsBefore = await prisma.$queryRaw<{ v: number }[]>`
        SELECT version AS v FROM scheduling_settings`;
      const report = s.ok(
        await s.call(owner, 'get', '/organization/eligibility-requirements/classification-report'),
        200,
      ).body as { issueDatesUnknown: number | null };
      expect(report.issueDatesUnknown).toBeGreaterThanOrEqual(1);
      const needsDates = await activate(owner, (await state(owner)).pendingCounts as object);
      s.problem(needsDates, 409, 'ISSUE_DATES_REQUIRED');
      const unknown = (
        needsDates.body as {
          unknownIssueDates: {
            count: number;
            qualifications: {
              qualificationId: string;
              personId: string;
              requirementIds: string[];
            }[];
          };
        }
      ).unknownIssueDates;
      expect(unknown.count).toBeGreaterThanOrEqual(1);
      expect(unknown.qualifications).toContainEqual(
        expect.objectContaining({ qualificationId: undatedQ, personId: undated.person }),
      );
      expect(String((needsDates.body as { detail?: string }).detail)).toMatch(
        /Record the issue date/,
      );
      // Read-only: the record, the settings and the state are unchanged.
      expect(
        await prisma.personQualification.findUniqueOrThrow({ where: { id: undatedQ } }),
      ).toEqual(before);
      expect(
        await prisma.$queryRaw<{ v: number }[]>`SELECT version AS v FROM scheduling_settings`,
      ).toEqual(settingsBefore);
      expect(await state(owner)).toMatchObject({ state: 'NOT_ACTIVE' });
      // Remediation: record the issue date (an ordinary qualification correction).
      s.ok(
        await s.call(admin, 'patch', `/qualifications/${undatedQ}`, {
          version: before.version,
          reason: 'Synthetic: issue date recorded',
          issuedOn: d(-30),
        }),
        200,
      );
      const active = schedulingEligibilitySchema.parse(
        s.ok(await activate(owner, (await state(owner)).pendingCounts as object), 200).body,
      );
      expect(active).toMatchObject({ state: 'ACTIVE', activatedById: owner.user.id });
      s.problem(await activate(owner, counts), 409, 'CONFLICT');
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'organization.scheduling_eligibility.activated' },
      });
      expect(audit.details).toEqual(counts);
      // One-way in the database too.
      await expect(
        prisma.$executeRaw`UPDATE scheduling_settings SET eligibility_enforcement_active_at = NULL,
          eligibility_activated_by_id = NULL, eligibility_activation_reason = NULL,
          eligibility_activation_counts = NULL, version = version + 1`,
      ).rejects.toThrow(/one-way/);
      await expect(prisma.$executeRaw`DELETE FROM scheduling_settings`).rejects.toThrow(
        /never deleted/,
      );
      expect((await state(owner)).state).toBe('ACTIVE');
    });
  });

  describe('after activation (R3 tiers; S35 holders at publication)', () => {
    it('UNVERIFIED, EXPIRED by the end of an overnight duty, and REVOKED never meet a blocking requirement', async () => {
      const typeId = await qualificationType();
      const blockingRequirement = async () => {
        const ctx = await setup();
        await requirement(typeId, ctx.program, 'BLOCKING');
        return ctx;
      };
      const date = nextDay();
      // Unverified.
      const a = await blockingRequirement();
      await qualification(a.person, typeId, { verify: null });
      // Expires on the duty's start date; the overnight duty ends the next day.
      const b = await blockingRequirement();
      await qualification(b.person, typeId, { expiresOn: date });
      // Verified, then revoked.
      const c = await blockingRequirement();
      await qualification(c.person, typeId, { verify: 'REVOKED' });
      for (const ctx of [a, b, c]) {
        const res = await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: ctx.assignment,
          localDate: date,
          localStartTime: '22:00',
          localEndTime: '02:00',
          endDayOffset: 1,
          reason: 'Synthetic one-off',
        });
        const problem = s.problem(res, 422, 'NOT_ELIGIBLE');
        expect(body(res).eligibilityFindings).toEqual([
          expect.objectContaining({ enforcement: 'BLOCKING', outcome: 'UNMET' }),
        ]);
        expect(problem.detail).toMatch(/mandatory eligibility requirement/);
        // No qualification or verification ids are disclosed.
        expect(res.text).not.toMatch(/qualificationId|verificationId|MISSING|UNVERIFIED|EXPIRED/);
        expect(
          await prisma.shiftOccurrence.count({ where: { assignmentId: ctx.assignment } }),
        ).toBe(0);
      }
    });

    it('PP-L4: a qualification issued after the duty starts never meets it; issued that day or undated does', async () => {
      // Owner rule (2026-11-12, OPEN-DECISIONS §13): a qualification whose issue date is later
      // than the duty's start date must not satisfy the requirement; expiry stays checked
      // against the end date. An unknown issue date is not "later".
      const typeId = await qualificationType();
      const date = nextDay();
      const withIssue = async (issuedOn?: string) => {
        const ctx = await setup();
        await requirement(typeId, ctx.program, 'BLOCKING');
        const q = s.ok(
          await s.call(admin, 'post', `/people/${ctx.person}/qualifications`, {
            qualificationTypeId: typeId,
            ...(issuedOn ? { issuedOn } : {}),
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
        return ctx;
      };
      const oneOff = (assignmentId: string, extra: Record<string, unknown> = {}) =>
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId,
          localDate: date,
          localStartTime: '22:00',
          localEndTime: '02:00',
          endDayOffset: 1,
          reason: 'Synthetic one-off',
          ...extra,
        });
      // Issued on the duty's end date (after its start): refused, as if not held.
      const late = await withIssue(addDays(date, 1));
      const refused = await oneOff(late.assignment);
      s.problem(refused, 422, 'NOT_ELIGIBLE');
      expect(body(refused).eligibilityFindings).toEqual([
        expect.objectContaining({ enforcement: 'BLOCKING', outcome: 'UNMET' }),
      ]);
      expect(await prisma.shiftOccurrence.count({ where: { assignmentId: late.assignment } })).toBe(
        0,
      );
      // Issued on the duty's start date, or with no issue date: met.
      for (const ctx of [await withIssue(date), await withIssue()]) {
        s.ok(await oneOff(ctx.assignment), 201);
      }
    });

    it('PP-L4: a later-issued qualification blocks existing (backfilled) duties at publication and in the report', async () => {
      const typeId = await qualificationType();
      const { program, person, assignment } = await setup();
      const date = nextDay();
      // The duty exists before the requirement does (as historical or backfilled duties do).
      const x = await duty(assignment, date);
      const r = await requirement(typeId, program, 'BLOCKING');
      const q = s.ok(
        await s.call(admin, 'post', `/people/${person}/qualifications`, {
          qualificationTypeId: typeId,
          issuedOn: addDays(date, 2),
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
      const pv = await preview(program, date);
      expect(pv.blocking).toContainEqual({
        code: 'SAFEGUARDING_REQUIREMENT_UNMET',
        subjectType: 'OCCURRENCE',
        subjectId: x.id,
        requirementId: r.id,
      });
      s.problem(await publish(program, date), 422, 'PUBLICATION_BLOCKED');
      expect(
        (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } })).publishedRevision,
      ).toBeNull();
      // The report's SQL form agrees: the duty counts as unmet (PP-L4 in MET_SQL).
      const report = s.ok(
        await s.call(owner, 'get', '/organization/eligibility-requirements/classification-report'),
        200,
      ).body as { items: { requirementId: string; unmetFutureDuties: number | null }[] };
      expect(report.items.find((i) => i.requirementId === r.id)?.unmetFutureDuties).toBe(1);
    });

    it('bulk one-off creation applies the same eligibility checks to every item (Scenario F)', async () => {
      const blockingType = await qualificationType();
      const advisoryType = await qualificationType();
      const { program, assignment, person } = await setup();
      await requirement(blockingType, program, 'BLOCKING');
      const date = nextDay();
      const bulk = (extra: Record<string, unknown> = {}) =>
        s.call(owner, 'post', '/schedules/occurrences/bulk', {
          assignmentId: assignment,
          items: [
            { localDate: date, localStartTime: '09:00', localEndTime: '10:00' },
            { localDate: addDays(date, 1), localStartTime: '09:00', localEndTime: '10:00' },
          ],
          reason: 'Synthetic bulk one-off',
          ...extra,
        });
      // Blocking unmet: refused for the whole request; nothing is written.
      const refused = await bulk();
      s.problem(refused, 422, 'NOT_ELIGIBLE');
      // One finding per item.
      expect(body(refused).eligibilityFindings).toEqual([
        expect.objectContaining({ enforcement: 'BLOCKING', outcome: 'UNMET' }),
        expect.objectContaining({ enforcement: 'BLOCKING', outcome: 'UNMET' }),
      ]);
      expect(await prisma.shiftOccurrence.count({ where: { assignmentId: assignment } })).toBe(0);
      // Once met, an advisory requirement warns: acknowledgement with a reason is required.
      await qualification(person, blockingType, {});
      await requirement(advisoryType, program, 'ADVISORY');
      s.problem(await bulk(), 409, 'WARNINGS_UNACKNOWLEDGED');
      s.problem(
        await bulk({ acknowledgeWarnings: ['ELIGIBILITY_ADVISORY_UNMET'] }),
        400,
        'VALIDATION_FAILED',
      );
      expect(await prisma.shiftOccurrence.count({ where: { assignmentId: assignment } })).toBe(0);
      const created = s.ok(
        await bulk({
          acknowledgeWarnings: ['ELIGIBILITY_ADVISORY_UNMET'],
          eligibilityAcknowledgementReason: ACK_REASON,
        }),
        201,
      ).body as { created: number; occurrenceIds: string[] };
      expect(created.created).toBe(2);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'schedule.eligibility.acknowledged',
            subjectId: { in: created.occurrenceIds },
          },
        }),
      ).toBe(2);
    });

    it('security review H1 (bypass attempts): no downgrade by ending, recreating, classifying or racing', async () => {
      const typeId = await qualificationType();
      const { program, assignment } = await setup();
      // A working duty that exists before the requirement (publication is checked later).
      const date = nextDay();
      await duty(assignment, date);
      const blocking = await requirement(typeId, program, 'BLOCKING');
      const reqPath = `/organization/eligibility-requirements/${blocking.id}`;
      // 1. Ending: any date (past, today, future) is refused for the Admin.
      for (const endDate of [d(-1), d(0), d(30)]) {
        s.problem(
          await s.call(admin, 'post', `${reqPath}/end`, {
            version: blocking.version,
            endDate,
            reason: 'Probe end',
          }),
          403,
          'FORBIDDEN',
        );
      }
      // 2. Classification downgrade is refused for the Admin.
      s.problem(
        await s.call(admin, 'post', `${reqPath}/classify`, {
          version: blocking.version,
          enforcement: 'ADVISORY',
          reason: 'Probe downgrade',
        }),
        403,
        'FORBIDDEN',
      );
      // 3. Recreation: an ADVISORY copy over the same period is refused (clash), today and later.
      for (const startDate of [d(0), d(60)]) {
        s.problem(
          await s.call(admin, 'post', '/organization/eligibility-requirements', {
            qualificationTypeId: typeId,
            programId: program,
            startDate,
            enforcement: 'ADVISORY',
          }),
          409,
          'CONFLICT',
        );
      }
      // 4. An additional ADVISORY requirement with a different scope is additive: the BLOCKING
      //    requirement still blocks publication for an unqualified holder.
      s.ok(
        await s.call(admin, 'post', '/organization/eligibility-requirements', {
          qualificationTypeId: typeId,
          programId: program,
          positionId: position,
          startDate: d(-60),
          enforcement: 'ADVISORY',
        }),
        201,
      );
      // A new one-off duty for the unqualified holder is refused outright.
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: nextDay(),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'Probe one-off',
        }),
        422,
        'NOT_ELIGIBLE',
      );
      const blocked = await publish(program, date, ['ELIGIBILITY_ADVISORY_UNMET']);
      s.problem(blocked, 422, 'PUBLICATION_BLOCKED');
      expect(JSON.stringify(blocked.body)).toContain('SAFEGUARDING_REQUIREMENT_UNMET');
      // 5. Nothing changed the BLOCKING requirement.
      const after = await prisma.eligibilityRequirement.findUniqueOrThrow({
        where: { id: blocking.id },
      });
      expect(after.enforcement).toBe('BLOCKING');
      expect(after.endDate).toBeNull();
      expect(after.version).toBe(blocking.version);
      // 6. Race: the Owner upgrades ADVISORY -> BLOCKING while the Admin ends it. The Admin's end
      //    may succeed only if it ran while the requirement was ADVISORY (12 laps).
      let endWon = 0;
      let classifyWon = 0;
      for (let lap = 0; lap < 12; lap += 1) {
        const t = await qualificationType();
        const r = await requirement(t, program, 'ADVISORY');
        const p = `/organization/eligibility-requirements/${r.id}`;
        const [e, c] = await Promise.all([
          s.call(admin, 'post', `${p}/end`, { version: r.version, endDate: d(-1), reason: 'Race' }),
          s.call(owner, 'post', `${p}/classify`, {
            version: r.version,
            enforcement: 'BLOCKING',
            reason: 'Race',
          }),
        ]);
        const row = await prisma.eligibilityRequirement.findUniqueOrThrow({ where: { id: r.id } });
        if (e.status === 200) {
          // The end ran first, on the ADVISORY version; the stale classification then failed.
          expect((e.body as { enforcement: string }).enforcement).toBe('ADVISORY');
          expect(c.status).toBe(409);
          expect(row.enforcement).toBe('ADVISORY');
          expect(row.endDate).not.toBeNull();
          endWon += 1;
        } else {
          // The classification ran first; the Admin's end is refused (stale version or Owner-only).
          expect(c.status).toBe(200);
          expect([403, 409]).toContain(e.status);
          expect(row.enforcement).toBe('BLOCKING');
          expect(row.endDate).toBeNull();
          classifyWon += 1;
        }
        // Whatever the order, an ended BLOCKING requirement was never ended by the Admin.
        const ended = await prisma.auditEvent.findMany({
          where: { action: 'organization.eligibility_requirement.ended', subjectId: r.id },
        });
        expect(ended.length).toBe(e.status === 200 ? 1 : 0);
      }
      process.stdout.write(`H1 race: endWon=${endWon} classifyWon=${classifyWon}\n`);
      // 7. There is no route that edits or deletes a requirement (P34A-1).
      for (const method of ['patch', 'put'] as const) {
        expect([404, 405]).toContain((await s.call(admin, method, reqPath, {})).status);
      }
      const del = await request(httpServer(app))
        .delete(`/api/v1${reqPath}`)
        .set('cookie', admin.session.cookie)
        .set('x-csrf-token', admin.session.csrfToken);
      expect([404, 405]).toContain(del.status);
    });

    it('a met requirement never blocks; the snapshot records the evidence and never changes', async () => {
      const typeId = await qualificationType();
      const { program, assignment, person } = await setup();
      const r = await requirement(typeId, program, 'BLOCKING');
      const q = await qualification(person, typeId, { expiresOn: d(400) });
      const date = nextDay();
      const x = await duty(assignment, date);
      s.ok(await publish(program, date), 201);
      const snap = await snapshot(x.id);
      expect(snap).toMatchObject({
        enforcement: 'ACTIVE',
        requirements: [{ requirementId: r.id, state: 'MET', qualificationId: q }],
      });
      const verificationId = (snap as { requirements: { verificationId: string }[] })
        .requirements[0]?.verificationId;
      expect(verificationId).toMatch(/^[0-9a-f-]{36}$/);
      // Append-only, and later evidence changes never rewrite it.
      await expect(
        prisma.$executeRaw`UPDATE schedule_publication_items SET eligibility_snapshot = '{}'::jsonb
                           WHERE subject_id = ${x.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      s.ok(
        await s.call(admin, 'post', `/qualifications/${q}/archive`, {
          version: (await prisma.personQualification.findUniqueOrThrow({ where: { id: q } }))
            .version,
          reason: 'Synthetic archive',
        }),
        200,
      );
      expect(await snapshot(x.id)).toEqual(snap);
    });

    it('publication is blocked when the holder stops meeting a BLOCKING requirement (S35)', async () => {
      const typeId = await qualificationType();
      const { program, assignment, person } = await setup();
      const q = await qualification(person, typeId);
      const r = await requirement(typeId, program, 'BLOCKING');
      const date = nextDay();
      const x = await duty(assignment, date);
      // The verification is revoked after the duty was created.
      const qv = await prisma.personQualification.findUniqueOrThrow({ where: { id: q } });
      s.ok(
        await s.call(owner, 'post', `/qualifications/${q}/verifications`, {
          qualificationVersion: qv.version,
          decision: 'REVOKED',
          method: 'ORIGINAL_SIGHTED',
          note: 'Synthetic revocation',
        }),
        201,
      );
      const pv = await preview(program, date);
      expect(pv.blocking).toContainEqual({
        code: 'SAFEGUARDING_REQUIREMENT_UNMET',
        subjectType: 'OCCURRENCE',
        subjectId: x.id,
        requirementId: r.id,
      });
      const res = await publish(program, date, [
        'ELIGIBILITY_ADVISORY_UNMET',
        'QUALIFICATION_EXPIRING',
      ]);
      s.problem(res, 422, 'PUBLICATION_BLOCKED');
      expect(body(res).publicationProblems).toEqual([
        {
          code: 'SAFEGUARDING_REQUIREMENT_UNMET',
          subjectType: 'OCCURRENCE',
          subjectId: x.id,
          requirementId: r.id,
        },
      ]);
      expect(
        (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } })).publishedRevision,
      ).toBeNull();
      // Cancelling it is never blocked by eligibility.
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${x.id}/cancel`, {
          version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } }))
            .version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic cancellation',
        }),
        200,
      );
    });

    it('ADVISORY unmet and EXPIRING_SOON warn and need acknowledgement (R3 tier 2)', async () => {
      const advisoryType = await qualificationType();
      const expiringType = await qualificationType();
      const { program, assignment, person } = await setup();
      await requirement(advisoryType, program, 'ADVISORY');
      await requirement(expiringType, program, 'BLOCKING');
      const date = nextDay();
      await qualification(person, expiringType, { expiresOn: addDays(date, 10) });
      // One-off creation needs the acknowledgement too.
      const create = (ack?: string[], why: string | null = ACK_REASON) =>
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: date,
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'Synthetic one-off',
          ...(ack ? { acknowledgeWarnings: ack } : {}),
          ...(ack && why ? { eligibilityAcknowledgementReason: why } : {}),
        });
      const refused = await create();
      s.problem(refused, 409, 'WARNINGS_UNACKNOWLEDGED');
      expect(
        body(refused)
          .publicationWarnings?.map((w) => w.code)
          .sort(),
      ).toEqual(['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING']);
      // Security review M1 (R3.2): an acknowledgement needs a reason, and is audited.
      s.problem(
        await create(['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING'], null),
        400,
        'VALIDATION_FAILED',
      );
      const x = s.ok(await create(['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING']), 201)
        .body as { id: string };
      const ackAudit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'schedule.eligibility.acknowledged', subjectId: x.id },
      });
      expect(ackAudit.details).toMatchObject({
        codes: ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING'],
      });
      const res = await publish(program, date);
      s.problem(res, 409, 'WARNINGS_UNACKNOWLEDGED');
      s.problem(
        await publish(
          program,
          date,
          ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING'],
          null,
        ),
        400,
        'VALIDATION_FAILED',
      );
      s.ok(
        await publish(program, date, ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING']),
        201,
      );
      expect(await snapshot(x.id)).toMatchObject({
        enforcement: 'ACTIVE',
        acknowledged: ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING'],
        acknowledgementReason: ACK_REASON,
      });
    });

    it('an unclassified requirement (impossible through the API) blocks with its own reason', async () => {
      const typeId = await qualificationType();
      const { program, assignment } = await setup();
      const date = nextDay();
      const x = await duty(assignment, date);
      const legacy = await legacyRequirement(typeId, program);
      const res = await publish(program, date);
      s.problem(res, 422, 'PUBLICATION_BLOCKED');
      expect(body(res).publicationProblems).toEqual([
        {
          code: 'REQUIREMENT_UNCLASSIFIED',
          subjectType: 'OCCURRENCE',
          subjectId: x.id,
          requirementId: legacy,
        },
      ]);
      // Classify it so the rest of the suite is unaffected.
      s.ok(
        await s.call(owner, 'post', `/organization/eligibility-requirements/${legacy}/classify`, {
          version: 1,
          enforcement: 'ADVISORY',
          reason: 'Synthetic',
        }),
        200,
      );
    });

    it('workforce impact: a REASSIGN target that fails a blocking requirement is refused; ineligible successors stay drafts', async () => {
      const typeId = await qualificationType();
      const { program, assignment, person } = await setup();
      await qualification(person, typeId);
      await requirement(typeId, program, 'BLOCKING');
      // The target (another Person in the program) does not meet it.
      const target = await s.person(owner);
      const te = await s.engagement(owner, target, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const targetAssignment = (
        await s.assignment(owner, te.id, {
          positionId: position,
          programId: program,
          startDate: d(-30),
        })
      ).id;
      const date = nextDay();
      await duty(assignment, date);
      s.ok(await publish(program, date), 201);
      const end = (extra: Record<string, unknown>) =>
        s.call(
          owner,
          'post',
          `/assignments/${assignment}/end`,
          {
            version: 0,
            endDate: d(1),
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic end',
            ...extra,
          },
          randomUUID(),
        );
      const version = async () =>
        (await prisma.assignment.findUniqueOrThrow({ where: { id: assignment } })).version;
      const refusal = s.problem(await end({ version: await version() }), 409, 'SCHEDULE_IMPACT');
      const res = await end({
        version: await version(),
        scheduleResolution: {
          acknowledgeWarnings: [UNDELIVERABLE],
          impactToken: refusal.scheduleImpact?.impactToken,
          uncovered: { action: 'REASSIGN', toAssignmentId: targetAssignment },
        },
      });
      s.problem(res, 422, 'NOT_ELIGIBLE');
      expect(body(res).eligibilityFindings).toEqual([
        expect.objectContaining({
          assignmentId: targetAssignment,
          outcome: 'UNMET',
          occurrenceId: null,
        }),
      ]);
      expect(
        (await prisma.assignment.findUniqueOrThrow({ where: { id: assignment } })).endDate,
      ).toBeNull();
    });

    it("move-future-duties: a successor whose holder fails the target program's blocking requirement stays a draft (control: eligible is published)", async () => {
      for (const eligible of [false, true]) {
        const typeId = await qualificationType();
        const { program, assignment, engagement, person } = await setup();
        const targetProgram = await s.program(owner, `Synthetic Target ${s.letters()}`);
        const target = (
          await s.assignment(owner, engagement, {
            positionId: position,
            programId: targetProgram,
            startDate: d(-30),
          })
        ).id;
        await requirement(typeId, targetProgram, 'BLOCKING');
        if (eligible) await qualification(person, typeId);
        const date = nextDay();
        void program;
        await duty(assignment, date);
        s.ok(await publish(program, date), 201);
        const res = s.ok(
          await s.call(
            owner,
            'post',
            `/schedules/assignments/${assignment}/move-future-duties`,
            {
              acknowledgeWarnings: [UNDELIVERABLE],
              version: (await prisma.assignment.findUniqueOrThrow({ where: { id: assignment } }))
                .version,
              toAssignmentId: target,
              fromDate: date,
              previewToken: await movePreviewToken(app, owner, assignment, target, date),
              reason: 'Synthetic move',
            },
            randomUUID(),
          ),
          200,
        );
        const moved = (res.body as { moved: { to: string }[] }).moved;
        const successor = await prisma.shiftOccurrence.findUniqueOrThrow({
          where: { id: moved[0]?.to as string },
        });
        expect(successor.publishedRevision !== null).toBe(eligible);
      }
    });

    it('race: a classification upgrade and a publication serialize; the outcome matches the rule set seen', async () => {
      const typeId = await qualificationType();
      const { program, assignment } = await setup();
      const r = await requirement(typeId, program, 'ADVISORY');
      let version = r.version;
      const classify = (enforcement: 'ADVISORY' | 'BLOCKING') =>
        s.call(owner, 'post', `/organization/eligibility-requirements/${r.id}/classify`, {
          version,
          enforcement,
          reason: 'Synthetic race',
        });
      for (let lap = 0; lap < 8; lap++) {
        const date = nextDay();
        const x = await duty(assignment, date, '09:00', '10:00', {
          acknowledgeWarnings: ['ELIGIBILITY_ADVISORY_UNMET'],
          eligibilityAcknowledgementReason: ACK_REASON,
        });
        const [pub, up] = await Promise.all([
          publish(program, date, ['ELIGIBILITY_ADVISORY_UNMET']),
          classify('BLOCKING'),
        ]);
        expect(up.status).toBe(200);
        version += 1;
        const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } });
        if (pub.status === 201) {
          // Published before the upgrade, under ADVISORY (recorded as such).
          expect(row.publishedRevision).not.toBeNull();
          expect(await snapshot(x.id)).toMatchObject({
            requirements: [{ requirementId: r.id, enforcement: 'ADVISORY', state: 'MISSING' }],
          });
        } else {
          // The upgrade came first: nothing published. Before the preview, the publication is
          // blocked under the BLOCKING rule; after it (Batch 3.6, G7), the reviewed preview is
          // stale, because the requirement's tier it showed changed.
          if (pub.status === 409) {
            expect(body(pub).code).toBe('PUBLICATION_PREVIEW_STALE');
          } else {
            expect(pub.status).toBe(422);
            expect(body(pub).publicationProblems?.map((p) => p.code)).toEqual([
              'SAFEGUARDING_REQUIREMENT_UNMET',
            ]);
          }
          expect(row.publishedRevision).toBeNull();
          // Leave nothing pending for the next lap.
          s.ok(
            await s.call(owner, 'post', `/schedules/occurrences/${x.id}/cancel`, {
              version: row.version,
              reasonCategory: 'SCHEDULE_CHANGE',
              reason: 'Synthetic race cleanup',
            }),
            200,
          );
        }
        s.ok(await classify('ADVISORY'), 200);
        version += 1;
      }
    });
  });

  describe('transactional permission rechecks (security review M2; S43)', () => {
    /**
     * A deterministic race barrier. The test holds the access-control lock exclusively, as a
     * real grant revocation does, in its own transaction (so both shared and exclusive
     * operations park behind it), fires the request, and waits until
     * PostgreSQL reports a backend waiting for that exact lock in this database. That wait
     * proves the request passed its route guard (which runs before any lock) and is parked
     * before the transactional recheck. `between` then runs inside the lock-holding
     * transaction (for example, a grant revocation), which commits and releases the lock.
     */
    async function raceAgainstRecheck(
      send: () => Promise<request.Response>,
      between: (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => Promise<void>,
    ): Promise<request.Response> {
      const waiters = () =>
        prisma.$queryRaw<{ pid: number; query: string; wait_event_type: string | null }[]>`
          SELECT l.pid, a.query, a.wait_event_type FROM pg_locks l
          JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND NOT l.granted
            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND ((l.classid::bigint << 32) | l.objid::bigint) = ${ACCESS_CONTROL_LOCK_KEY}::bigint`;
      let pending: Promise<request.Response> | undefined;
      let settled = false;
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
          // Nothing else is waiting before the request is sent (the waiter below is ours).
          expect(await waiters()).toEqual([]);
          pending = send().finally(() => {
            settled = true;
          });
          const deadline = Date.now() + 15_000;
          let parked: Awaited<ReturnType<typeof waiters>>;
          for (;;) {
            parked = await waiters();
            // Fully parked: pg_locks lists the ungranted request as soon as it is queued, and
            // the backend sets wait_event_type = 'Lock' a moment later, just before sleeping.
            // Wait for both (an observation taken in between is not yet a parked request).
            // pg_stat_activity.query comes from a backend-status snapshot that is not atomic
            // with pg_locks or the live wait_event_type: one sample can pair a request already
            // parked on the lock with the text of its previous statement (the route guard's
            // grant lookup). Wait until the same sample also shows the lock statement.
            if (
              settled ||
              (parked.length >= 1 &&
                parked.every(
                  (p) =>
                    p.wait_event_type === 'Lock' &&
                    /pg_advisory_xact_lock(_shared)?\(/.test(p.query),
                ))
            ) {
              break;
            }
            if (Date.now() > deadline) throw new Error('the request never reached the lock');
            await new Promise((resolve) => setImmediate(resolve));
          }
          // Self-verification of the race window: exactly one backend is parked on the
          // access-control lock statement of a mutation (AccessMutations.run takes it before
          // the recheck), and the request has not completed. So the route guard has passed
          // and the recheck has not run yet when `between` commits.
          expect(settled).toBe(false);
          expect(parked).toHaveLength(1);
          expect(parked[0]).toMatchObject({ wait_event_type: 'Lock' });
          expect(parked[0]?.query).toMatch(/pg_advisory_xact_lock(_shared)?\(/);
          await between(tx);
          expect(settled).toBe(false);
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
      if (!pending) throw new Error('request not started');
      return pending;
    }

    const classifyCall = (actor: Actor, id: string, version: number, enforcement: string) => () =>
      s
        .call(actor, 'post', `/organization/eligibility-requirements/${id}/classify`, {
          version,
          enforcement,
          reason: 'Race classification',
        })
        .then((r) => r);

    const revoke =
      (grantId: string) =>
      async (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => {
        await tx.userRoleGrant.update({
          where: { id: grantId },
          data: { revokedAt: new Date(), revokedById: owner.user.id, revocationReason: 'REVOKED' },
        });
      };

    async function delegatedAdmin(roles: readonly ('ADMIN' | 'OWNER')[]) {
      const actor = await actorWith(app, roles, 'Synthetic Race Admin');
      const grants = await prisma.userRoleGrant.findMany({
        where: { userId: actor.user.id, revokedAt: null },
        include: { role: { select: { key: true } } },
      });
      const grantOf = (key: string) => {
        const g = grants.find((x) => x.role.key === key);
        if (!g) throw new Error(`no ${key} grant`);
        return g.id;
      };
      return { actor, grantOf };
    }

    const requirementState = async (id: string) =>
      prisma.eligibilityRequirement.findUniqueOrThrow({
        where: { id },
        select: { enforcement: true, version: true, endDate: true, updatedAt: true },
      });

    it('control: with the same barrier and no revocation, the parked classification succeeds', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const r = await requirement(typeId, program, 'ADVISORY');
      const { actor } = await delegatedAdmin(['ADMIN']);
      const res = await raceAgainstRecheck(
        classifyCall(actor, r.id, r.version, 'BLOCKING'),
        async () => {},
      );
      s.ok(res, 200);
      expect((await requirementState(r.id)).enforcement).toBe('BLOCKING');
    }, 60_000);

    it('organization.manage revoked after the route guard: the classification is refused in the transaction', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const r = await requirement(typeId, program, 'ADVISORY');
      const before = await requirementState(r.id);
      const { actor, grantOf } = await delegatedAdmin(['ADMIN']);
      const res = await raceAgainstRecheck(
        classifyCall(actor, r.id, r.version, 'BLOCKING'),
        revoke(grantOf('ADMIN')),
      );
      s.problem(res, 403, 'FORBIDDEN');
      // The requirement is unchanged and no successful classification was committed.
      expect(await requirementState(r.id)).toEqual(before);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'organization.eligibility_requirement.classified', subjectId: r.id },
        }),
      ).toBe(0);
      // The refusal comes from the transactional recheck (not the route guard), and is audited
      // after the rollback as access.denied.
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({ outcome: 'DENIED' });
      expect(denied[0]?.details).toMatchObject({
        required: ['organization.manage'],
        where: 'transaction',
      });
    }, 60_000);

    it('Owner authority revoked after the route guard: the BLOCKING -> ADVISORY downgrade is refused by its own recheck', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const r = await requirement(typeId, program, 'BLOCKING');
      const before = await requirementState(r.id);
      // Both roles: organization.manage (ADMIN) survives the revocation, so only the
      // downgrade-specific Owner-only recheck can refuse.
      const { actor, grantOf } = await delegatedAdmin(['ADMIN', 'OWNER']);
      const res = await raceAgainstRecheck(
        classifyCall(actor, r.id, r.version, 'ADVISORY'),
        revoke(grantOf('OWNER')),
      );
      s.problem(res, 403, 'FORBIDDEN');
      expect(await requirementState(r.id)).toEqual(before);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'organization.eligibility_requirement.classified', subjectId: r.id },
        }),
      ).toBe(0);
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({
        outcome: 'DENIED',
        subjectType: 'eligibility_requirement',
        subjectId: r.id,
      });
      expect(denied[0]?.details).toMatchObject({
        required: ['organization.manage_safeguarding'],
        where: 'eligibility:downgrade',
      });
      // Control: the requirement is not stuck; the Owner can still downgrade it.
      s.ok(await classifyCall(owner, r.id, before.version, 'ADVISORY')(), 200);
    }, 60_000);

    it('Owner authority revoked after the route guard: ending a BLOCKING requirement is refused by its own recheck', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const r = await requirement(typeId, program, 'BLOCKING');
      const before = await requirementState(r.id);
      const { actor, grantOf } = await delegatedAdmin(['ADMIN', 'OWNER']);
      const res = await raceAgainstRecheck(
        () =>
          s
            .call(actor, 'post', `/organization/eligibility-requirements/${r.id}/end`, {
              version: r.version,
              endDate: d(-1),
              reason: 'Race end',
            })
            .then((x) => x),
        revoke(grantOf('OWNER')),
      );
      s.problem(res, 403, 'FORBIDDEN');
      expect(await requirementState(r.id)).toEqual(before);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'organization.eligibility_requirement.ended', subjectId: r.id },
        }),
      ).toBe(0);
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]?.details).toMatchObject({ where: 'eligibility:end_blocking' });
    }, 60_000);

    it('control and race for activation: Owner authority revoked after the route guard is refused by the activation recheck', async () => {
      // Enforcement is already active here: an authorized activation reaches the one-way check
      // (409), which comes after the Owner-only recheck.
      const activateCall = (actor: Actor) => () =>
        s
          .call(actor, 'post', '/organization/scheduling-eligibility/activate', {
            reason: 'Race activation',
            confirmation: 'ENFORCE ELIGIBILITY',
            expectedBlockedDuties: { blockedPublishedDuties: 0, blockedWorkingDuties: 0 },
          })
          .then((x) => x);
      const control = await delegatedAdmin(['OWNER']);
      s.problem(
        await raceAgainstRecheck(activateCall(control.actor), async () => {}),
        409,
        'CONFLICT',
      );
      const before = await prisma.schedulingSettings.findFirstOrThrow();
      const { actor, grantOf } = await delegatedAdmin(['OWNER']);
      const res = await raceAgainstRecheck(activateCall(actor), revoke(grantOf('OWNER')));
      s.problem(res, 403, 'FORBIDDEN');
      expect(await prisma.schedulingSettings.findFirstOrThrow()).toEqual(before);
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]?.details).toMatchObject({
        required: ['organization.manage_safeguarding'],
        where: 'eligibility:activate',
      });
    }, 60_000);

    it('organization.manage revoked after the route guard: creating a requirement is refused in the transaction', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const { actor, grantOf } = await delegatedAdmin(['ADMIN']);
      const res = await raceAgainstRecheck(
        () =>
          s
            .call(actor, 'post', '/organization/eligibility-requirements', {
              qualificationTypeId: typeId,
              programId: program,
              startDate: d(0),
              enforcement: 'ADVISORY',
            })
            .then((x) => x),
        revoke(grantOf('ADMIN')),
      );
      s.problem(res, 403, 'FORBIDDEN');
      expect(
        await prisma.eligibilityRequirement.count({ where: { qualificationTypeId: typeId } }),
      ).toBe(0);
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]?.details).toMatchObject({
        required: ['organization.manage'],
        where: 'transaction',
      });
    }, 60_000);

    it('R-1: a delegated Admin cannot classify an UNCLASSIFIED requirement as ADVISORY, nor then end it', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const legacy = await legacyRequirement(typeId, program);
      const at = (id: string, action: string) =>
        `/organization/eligibility-requirements/${id}/${action}`;
      const classifyAs = (actor: Actor, id: string, version: number, enforcement: string) =>
        s.call(actor, 'post', at(id, 'classify'), {
          version,
          enforcement,
          reason: 'R-1 classification',
        });
      const endIt = (actor: Actor, id: string, version: number) =>
        s.call(actor, 'post', at(id, 'end'), { version, endDate: d(-1), reason: 'R-1 end' });
      const before = await requirementState(legacy);
      expect(before.enforcement).toBe('UNCLASSIFIED');
      const { actor } = await delegatedAdmin(['ADMIN']);
      // Step 1 of the loophole: UNCLASSIFIED -> ADVISORY by a delegate is refused, audited.
      s.problem(await classifyAs(actor, legacy, before.version, 'ADVISORY'), 403, 'FORBIDDEN');
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({
        subjectType: 'eligibility_requirement',
        subjectId: legacy,
      });
      expect(denied[0]?.details).toMatchObject({
        required: ['organization.manage_safeguarding'],
        where: 'eligibility:unclassified_advisory',
      });
      // Step 2: ending the still-UNCLASSIFIED requirement is refused too (P34A-15).
      s.problem(await endIt(actor, legacy, before.version), 403, 'FORBIDDEN');
      expect(await requirementState(legacy)).toEqual(before);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: {
              in: [
                'organization.eligibility_requirement.classified',
                'organization.eligibility_requirement.ended',
              ],
            },
            subjectId: legacy,
          },
        }),
      ).toBe(0);
      // UNCLASSIFIED -> BLOCKING stays delegable (approved policy); the BLOCKING -> ADVISORY
      // downgrade and its end stay Owner-only.
      const other = await legacyRequirement(await qualificationType(), program);
      const upgraded = eligibilityRequirementSchema.parse(
        s.ok(await classifyAs(actor, other, 1, 'BLOCKING'), 200).body,
      );
      expect(upgraded).toMatchObject({ enforcement: 'BLOCKING', version: 2 });
      s.problem(await classifyAs(actor, other, 2, 'ADVISORY'), 403, 'FORBIDDEN');
      s.problem(await endIt(actor, other, 2), 403, 'FORBIDDEN');
      // The Owner may classify as ADVISORY; an ADVISORY requirement is then ordinary.
      s.ok(await classifyAs(owner, legacy, before.version, 'ADVISORY'), 200);
      s.ok(await endIt(actor, legacy, before.version + 1), 200);
    });

    it('R-1 race: Owner authority revoked after the route guard: UNCLASSIFIED -> ADVISORY is refused by its recheck', async () => {
      const typeId = await qualificationType();
      const { program } = await setup();
      const legacy = await legacyRequirement(typeId, program);
      const before = await requirementState(legacy);
      // ADMIN keeps organization.manage, so only the R-1 Owner-only recheck can refuse.
      const { actor, grantOf } = await delegatedAdmin(['ADMIN', 'OWNER']);
      const res = await raceAgainstRecheck(
        classifyCall(actor, legacy, before.version, 'ADVISORY'),
        revoke(grantOf('OWNER')),
      );
      s.problem(res, 403, 'FORBIDDEN');
      expect(await requirementState(legacy)).toEqual(before);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'organization.eligibility_requirement.classified', subjectId: legacy },
        }),
      ).toBe(0);
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: actor.user.id },
      });
      expect(denied).toHaveLength(1);
      expect(denied[0]?.details).toMatchObject({
        required: ['organization.manage_safeguarding'],
        where: 'eligibility:unclassified_advisory',
      });
    }, 60_000);
  });
});
