import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  coverageAssignmentSchema,
  coverageRequirementSchema,
  expectedSegmentsResponseSchema,
  myScheduleResponseSchema,
  notificationListResponseSchema,
  notificationSchema,
  publicationPreviewSchema,
  publicationSchema,
  readAllNotificationsResponseSchema,
  scheduleImpactPreviewSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { refilterUndeliverable, undeliverableFor } from '../src/notifications/notices.js';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { writePublication } from '../src/scheduling/publication-writer.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient } from './support/link.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { assignmentVersion, movePreviewToken, scheduleClient } from './support/schedules.js';
import { connectForRaces } from './support/schedule-sql.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';
import { previewTokenFor, withPreviewToken } from './support/publication.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * Phase 3, Batch 3.5: in-app notifications, undeliverable recipients, `/me/schedule` and the
 * `ExpectedWorkSegment` contract against the real API and PostgreSQL 17 (synthetic data only;
 * BATCH-3.5-NOTES). Every Person here gets a full-entropy name, so the Phase 2 duplicate rule
 * can never refuse a fixture (the short-suffix collision recorded in 3.4B).
 */
describe('notifications and expected work (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let links: ReturnType<typeof linkClient>;
  let owner: Actor;
  let admin: Actor;
  let teacher: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  let day = 10;
  const nextDay = () => d((day += 1));

  /** A full-entropy, letters-only suffix (no duplicate-name collisions). */
  const uniq = () =>
    randomUUID()
      .replace(/-/g, '')
      .slice(0, 16)
      .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + Number.parseInt(c, 16)));

  async function person(ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT') {
    const res = s.ok(
      await s.call(owner, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Synthetic',
        legalFamilyName: `Notice ${uniq()}`,
        ageCategory,
      }),
      201,
    );
    return (res.body as { id: string }).id;
  }

  /** A program with a holder H and a supply substitute S (both adults, no accounts yet). */
  async function world(opts: { holderMinor?: boolean; subMinor?: boolean } = {}) {
    const program = await s.program(owner, `Synthetic Notice ${uniq()}`);
    const holder = await person(opts.holderMinor ? 'KNOWN_MINOR' : 'KNOWN_ADULT');
    const sub = await person(opts.subMinor ? 'KNOWN_MINOR' : 'KNOWN_ADULT');
    const he = await s.engagement(owner, holder, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const se = await s.engagement(owner, sub, { kind: 'TEMPORARY_PAID', startDate: d(-30) });
    const holderAssignment = (
      await s.assignment(owner, he.id, {
        positionId: teacher,
        programId: program,
        startDate: d(-30),
      })
    ).id;
    const subAssignment = (
      await s.assignment(owner, se.id, {
        positionId: teacher,
        programId: program,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    return { program, holder, sub, holderAssignment, subAssignment };
  }

  /** A signed-in Employee (EMPLOYEE at SELF) linked to the Person through the real API. */
  async function employeeOf(personId: string): Promise<Actor> {
    const user = await createTestUser(app, { displayName: 'Synthetic Employee' });
    await grantRole(app, user.id, 'EMPLOYEE');
    await links.link(owner, user.id, personId);
    return { user, session: await signIn(app, user) };
  }

  const duty = (assignmentId: string, date: string, from = '08:30', to = '15:30') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const publish = (actor: Actor, programId: string, date: string, extra = {}, key = randomUUID()) =>
    withPreviewToken(s, actor, { programId, from: date, to: date, ...extra }).then((body) =>
      s.call(actor, 'post', '/schedules/publications', body, key),
    );
  const published = async (actor: Actor, programId: string, date: string, extra = {}) =>
    publicationSchema.parse(
      s.ok(await publish(actor, programId, date, ackUndeliverable(extra)), 201).body,
    );
  const preview = async (actor: Actor, programId: string, date: string) =>
    publicationPreviewSchema.parse(
      s.ok(
        await s.call(
          actor,
          'get',
          `/schedules/publications/preview?programId=${programId}&from=${date}&to=${date}`,
        ),
        200,
      ).body,
    );

  const notices = (personId: string) =>
    prisma.notification.findMany({
      where: { recipientPersonId: personId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  const list = async (actor: Actor, query = '') =>
    notificationListResponseSchema.parse(
      s.ok(await s.call(actor, 'get', `/me/notifications${query}`), 200).body,
    );

  const request = async (
    occurrenceId: string,
    body: Record<string, unknown> = {},
    actor: Actor = admin,
  ) =>
    coverageRequirementSchema.parse(
      s.ok(
        await s.call(
          actor,
          'post',
          `/schedules/occurrences/${occurrenceId}/coverage-requirements`,
          {
            reasonCategory: 'ILLNESS',
            note: 'Synthetic: medical appointment',
            ...body,
          },
        ),
        201,
      ).body,
    );
  const cover = async (
    requirementId: string,
    body: Record<string, unknown>,
    actor: Actor = admin,
  ) =>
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
        201,
      ).body,
    );
  const segments = async (actor: Actor, personId: string, from: string, to: string, status = 200) =>
    s.ok(
      await s.call(
        actor,
        'get',
        `/schedules/expected-segments?personId=${personId}&from=${from}&to=${to}`,
      ),
      status,
    );
  const seg = async (actor: Actor, personId: string, from: string, to = from) =>
    expectedSegmentsResponseSchema.parse((await segments(actor, personId, from, to)).body);
  const local = (iso: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Toronto',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(iso));
  const spans = (items: { startAt: string; endAt: string; role: string }[]) =>
    items.map((i) => `${i.role}:${local(i.startAt)}-${local(i.endAt)}`);

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    links = linkClient(app, s);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    teacher = await s.position(owner, `Teacher ${uniq()}`);
  });

  afterEach(async () => {
    expect(await s.violations()).toEqual([]);
  });

  afterAll(async () => {
    await app.close();
  });

  // -------------------------------------------------------------------------
  // Publication notices (S21, S38; P35-1 to P35-4)
  // -------------------------------------------------------------------------

  it('1–2: a draft notifies nobody; publishing notifies the holder; a change and a cancellation notify again', async () => {
    const w = await world();
    const holder = await employeeOf(w.holder);
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    expect(await notices(w.holder)).toEqual([]);
    expect((await list(holder)).items).toEqual([]);
    const pub = await published(admin, w.program, date);
    let rows = await notices(w.holder);
    expect(rows).toMatchObject([
      {
        kind: 'DUTY_PUBLISHED',
        subjectType: 'OCCURRENCE',
        subjectId: o.id,
        occurrenceId: o.id,
        deliveryState: 'DELIVERABLE',
        publicationId: pub.id,
        readAt: null,
      },
    ]);
    const mine = await list(holder);
    expect(mine.unreadCount).toBe(1);
    expect(mine.items[0]).toMatchObject({
      kind: 'DUTY_PUBLISHED',
      detailsWithheld: false,
      details: { localDate: date, localStartTime: '08:30', localEndTime: '15:30', people: [] },
      link: { kind: 'MY_SCHEDULE', from: date, to: date },
    });
    // A pending change notifies nobody until it is published.
    s.ok(
      await s.call(admin, 'patch', `/schedules/occurrences/${o.id}`, {
        version: await s.version('occurrence', o.id),
        localStartTime: '09:00',
        localEndTime: '15:30',
        reason: 'Synthetic later start',
      }),
      200,
    );
    expect(await notices(w.holder)).toHaveLength(1);
    await published(admin, w.program, date);
    s.ok(
      await s.call(admin, 'post', `/schedules/occurrences/${o.id}/cancel`, {
        version: await s.version('occurrence', o.id),
        reasonCategory: 'SCHEDULE_CHANGE',
        reason: 'Synthetic cancellation',
      }),
      200,
    );
    expect(await notices(w.holder)).toHaveLength(2);
    await published(admin, w.program, date);
    rows = await notices(w.holder);
    expect(rows.map((r) => r.kind)).toEqual(['DUTY_PUBLISHED', 'DUTY_CHANGED', 'DUTY_CANCELLED']);
    // The published change is shown from the published state (09:00).
    const latest = (await list(holder)).items;
    expect(latest.find((n) => n.kind === 'DUTY_CHANGED')?.details?.localStartTime).toBe('09:00');
    // No notice is ever stored with free text: only ids, the date and the delivery state.
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      [
        'createdAt',
        'deliveryState',
        'id',
        'kind',
        'localDate',
        'occurrenceId',
        'publicationId',
        'readAt',
        'recipientPersonId',
        'subjectId',
        'subjectType',
      ].sort(),
    );
  });

  it('3: a rolled-back publication writes no notification', async () => {
    const w = await world();
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM shift_occurrences WHERE id = ${o.id}::uuid FOR UPDATE`;
        const written = await writePublication(tx, {
          kind: 'MANUAL',
          programId: w.program,
          from: date,
          to: date,
          occurrenceIds: [o.id],
          slotIds: [],
          actorUserId: admin.user.id,
        });
        // Control: inside the transaction the notice exists.
        expect(written.notices).toHaveLength(1);
        expect(await tx.notification.count({ where: { recipientPersonId: w.holder } })).toBe(1);
        throw new Error('synthetic rollback');
      }),
    ).rejects.toThrow('synthetic rollback');
    expect(await notices(w.holder)).toEqual([]);
    expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      status: 'DRAFT',
      publishedRevision: null,
    });
    // A publication refused before writing (unacknowledged warning) writes none either.
    s.problem(await publish(admin, w.program, date), 409, 'WARNINGS_UNACKNOWLEDGED');
    expect(await notices(w.holder)).toEqual([]);
  });

  it('4: an idempotent replay returns the same publication and writes no second notice', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    const key = randomUUID();
    // A replay resends the identical body, preview token included (Batch 3.6, G7).
    const body = ackUndeliverable({
      previewToken: await previewTokenFor(s, admin, { programId: w.program, from: date, to: date }),
    });
    const first = publicationSchema.parse(
      s.ok(await publish(admin, w.program, date, body, key), 201).body,
    );
    const again = publicationSchema.parse(
      s.ok(await publish(admin, w.program, date, body, key), 201).body,
    );
    expect(again.id).toBe(first.id);
    expect(again.undeliverable).toEqual(first.undeliverable);
    expect(await notices(w.holder)).toHaveLength(1);
    // A second publication with a new key has nothing pending: no notice.
    await published(admin, w.program, date);
    expect(await notices(w.holder)).toHaveLength(1);
  });

  it('5–7: EXPLORING/PROPOSED/DRAFT coverage notifies nobody; confirmation notifies both; a staged release only once published', async () => {
    const w = await world();
    const holder = await employeeOf(w.holder);
    const sub = await employeeOf(w.sub);
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    const exploring = await request(o.id, { releaseState: 'EXPLORING' });
    await cover(exploring.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    await published(admin, w.program, date);
    expect((await notices(w.holder)).map((r) => r.kind)).toEqual(['DUTY_PUBLISHED']);
    expect(await notices(w.sub)).toEqual([]);
    s.ok(
      await s.call(admin, 'post', `/schedules/coverage-requirements/${exploring.id}/withdraw`, {
        version: (
          await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: exploring.id } })
        ).version,
        reason: 'Synthetic: not needed',
      }),
      200,
    );
    const q = await request(o.id, { releaseState: 'RELEASED' });
    const c = await cover(q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    expect(c.status).toBe('DRAFT');
    expect(await notices(w.sub)).toEqual([]);
    await published(admin, w.program, date);
    expect((await notices(w.sub)).map((r) => [r.kind, r.subjectType, r.subjectId])).toEqual([
      ['COVERAGE_ASSIGNED', 'COVERAGE', c.id],
    ]);
    // The holder gets ONE notice for the duty (the request's release and the confirmation).
    expect((await notices(w.holder)).map((r) => r.kind)).toEqual([
      'DUTY_PUBLISHED',
      'DUTY_COVERED',
    ]);
    const holderView = (await list(holder)).items.find((n) => n.kind === 'DUTY_COVERED');
    expect(holderView?.details?.people).toHaveLength(1);
    expect(holderView?.details?.people[0]).toMatch(/^Synthetic Notice/);
    const subView = (await list(sub)).items[0];
    expect(subView).toMatchObject({ kind: 'COVERAGE_ASSIGNED', detailsWithheld: false });
    expect(subView?.details?.people[0]).toMatch(/^Synthetic Notice/);
    // Never the reason, the note or the pay arrangement.
    const text = JSON.stringify([await list(holder), await list(sub)]);
    expect(text).not.toMatch(/ILLNESS|medical|SEPARATELY_PAID|appointment/i);
    // A staged release (Q4) notifies nobody until published.
    s.ok(
      await s.call(admin, 'post', `/schedules/coverage-assignments/${c.id}/release`, {
        version: (await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: c.id } }))
          .version,
        reasonCategory: 'UNAVAILABLE',
      }),
      200,
    );
    expect(await notices(w.sub)).toHaveLength(1);
    await published(admin, w.program, date);
    expect((await notices(w.sub)).map((r) => r.kind)).toEqual([
      'COVERAGE_ASSIGNED',
      'COVERAGE_RELEASED',
    ]);
    // The confirmation's name disappears once the coverage is no longer confirmed (P35-7).
    const after = (await list(sub)).items.find((n) => n.kind === 'COVERAGE_ASSIGNED');
    expect(after?.details?.people).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Undeliverable recipients (R5.2; P35-8 to P35-12)
  // -------------------------------------------------------------------------

  it('8–10, 12: no account and an unusable account are undeliverable; acknowledgement is required; reasons need users.read', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    // The substitute's Person gets an INVITED (unusable) account.
    const invited = await createTestUser(app, { status: 'INVITED', withCredential: false });
    await links.link(owner, invited.id, w.sub);
    const p = await preview(admin, w.program, date);
    expect(p.undeliverable).toMatchObject({
      count: 1,
      people: [{ personId: w.holder, reason: 'NO_ACCOUNT' }],
    });
    expect(p.warnings).toContainEqual({ code: UNDELIVERABLE, subjectIds: [w.holder] });
    const refused = s.problem(
      await publish(admin, w.program, date),
      409,
      'WARNINGS_UNACKNOWLEDGED',
    );
    expect(refused.publicationWarnings).toEqual([{ code: UNDELIVERABLE, subjectIds: [w.holder] }]);
    expect((refused as { undeliverable?: unknown }).undeliverable).toMatchObject({ count: 1 });
    expect(await notices(w.holder)).toEqual([]);
    const pub = await published(admin, w.program, date);
    expect(pub.warningsAcknowledged).toContain(UNDELIVERABLE);
    expect(pub.undeliverable.count).toBe(1);
    expect(await notices(w.holder)).toMatchObject([{ deliveryState: 'UNDELIVERABLE_AT_CREATION' }]);
    expect(
      (await prisma.schedulePublication.findUniqueOrThrow({ where: { id: pub.id } }))
        .undeliverableCount,
    ).toBe(1);
    // The unusable (INVITED) account: ACCOUNT_UNAVAILABLE, on the coverage views as well.
    const o2 = await duty(w.holderAssignment, nextDay());
    const q = await request(o2.id, { releaseState: 'RELEASED' });
    const c = await cover(q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    expect(c.undeliverable?.count).toBe(2);
    expect((c.undeliverable?.people ?? []).map((p) => [p.personId, p.reason]).sort()).toEqual(
      [
        [w.sub, 'ACCOUNT_UNAVAILABLE'],
        [w.holder, 'NO_ACCOUNT'],
      ].sort(),
    );
    // A program scheduler without users.read: the same people, no reasons (P35-9).
    const role = await customRole(
      app,
      'Program scheduler (no users.read)',
      ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
      ['PROGRAM'],
    );
    const scheduler = await scopedActor(app, 'Synthetic Scheduler', role, 'PROGRAM', w.program);
    const o2Date = (
      await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o2.id } })
    ).localDate
      .toISOString()
      .slice(0, 10);
    const sp = await preview(scheduler, w.program, o2Date);
    expect(sp.undeliverable.count).toBe(2);
    for (const p2 of sp.undeliverable.people) expect(p2).not.toHaveProperty('reason');
  });

  it('11: hidden recipients are neither listed nor counted (another program, age protection)', async () => {
    const w = await world({ holderMinor: true });
    const other = await s.program(owner, `Synthetic Other ${uniq()}`);
    const authz = app.get(AuthorizationService);
    const role = await customRole(
      app,
      'Other-program reader',
      ['workforce.read', 'users.read'],
      ['PROGRAM'],
    );
    const outsider = await scopedActor(app, 'Synthetic Outsider', role, 'PROGRAM', other);
    const insiderRole = await customRole(app, 'Program reader', ['workforce.read'], ['PROGRAM']);
    const insider = await scopedActor(app, 'Synthetic Insider', insiderRole, 'PROGRAM', w.program);
    const reasons = new Map([
      [w.holder, 'NO_ACCOUNT' as const],
      [w.sub, 'NO_ACCOUNT' as const],
    ]);
    const as = async (a: Actor) =>
      undeliverableFor(
        prisma,
        {
          userId: a.user.id,
          grants: await authz.loadGrants(a.user.id),
          today,
          withReason: false,
        },
        reasons,
      );
    // Another program covers neither Person: nothing, not even a count.
    expect(await as(outsider)).toEqual({ count: 0, people: [] });
    // The program reader covers both, but the holder is age-protected (no read_minors).
    const seen = await as(insider);
    expect([seen.count, seen.people.map((p) => p.personId)]).toEqual([1, [w.sub]]);
    expect(seen.people[0]?.displayName).toMatch(/^Synthetic Notice/);
    expect(seen.people[0]).not.toHaveProperty('reason');
    // Security review L2: a stored (replayed) list is re-filtered the same way for the current
    // caller, and a stored reason survives only with users.read.
    const stored = {
      count: 2,
      people: [
        { personId: w.holder, displayName: 'Stored A', reason: 'NO_ACCOUNT' as const },
        { personId: w.sub, displayName: 'Stored B', reason: 'NO_ACCOUNT' as const },
      ],
    };
    const replay = async (a: Actor, withReason: boolean) =>
      refilterUndeliverable(
        prisma,
        { userId: a.user.id, grants: await authz.loadGrants(a.user.id), today, withReason },
        stored,
      );
    expect(await replay(outsider, true)).toEqual({ count: 0, people: [] });
    const replayed = await replay(insider, false);
    expect([replayed.count, replayed.people.map((p) => p.personId)]).toEqual([1, [w.sub]]);
    // The current name, not the stored one; no reason without users.read.
    expect(replayed.people[0]?.displayName).toMatch(/^Synthetic Notice/);
    expect(replayed.people[0]).not.toHaveProperty('reason');
    expect((await replay(owner, true)).people.map((p) => p.reason)).toEqual([
      'NO_ACCOUNT',
      'NO_ACCOUNT',
    ]);
  });

  it('security review L2: an idempotent replay re-filters the stored undeliverable list for the caller', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    // A replay resends the identical body, preview token included (Batch 3.6, G7).
    const reviewed = ackUndeliverable({
      previewToken: await previewTokenFor(s, admin, { programId: w.program, from: date, to: date }),
    });
    const key = randomUUID();
    const first = publicationSchema.parse(
      s.ok(await publish(admin, w.program, date, reviewed, key), 201).body,
    );
    expect(first.undeliverable.people.map((p) => p.personId)).toEqual([w.holder]);
    // The holder becomes age-protected; the admin has no read_minors.
    const version = (await prisma.person.findUniqueOrThrow({ where: { id: w.holder } })).version;
    s.ok(
      await s.call(owner, 'post', `/people/${w.holder}/age-classification`, {
        version,
        ageCategory: 'KNOWN_MINOR',
        reason: 'Synthetic: reclassified',
      }),
      200,
    );
    const again = s.ok(await publish(admin, w.program, date, reviewed, key), 201);
    const replayed = publicationSchema.parse(again.body);
    expect(replayed.id).toBe(first.id);
    expect(replayed.undeliverable).toEqual({ count: 0, people: [] });
    expect(JSON.stringify(again.body)).not.toContain(w.holder);
  });

  it('impact resolutions and move-future-duties require the acknowledgement; the impact preview lists the people', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    const impact = scheduleImpactPreviewSchema.parse(
      s.ok(
        await s.call(
          owner,
          'get',
          `/assignments/${w.holderAssignment}/schedule-impact?change=END&date=${d(1)}`,
        ),
        200,
      ).body,
    );
    expect(impact.undeliverable).toMatchObject({ count: 1, people: [{ personId: w.holder }] });
    const version = await assignmentVersion(app, w.holderAssignment);
    const call = async (resolution: Record<string, unknown>) =>
      s.call(
        owner,
        'post',
        `/assignments/${w.holderAssignment}/end`,
        {
          endDate: d(1),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
          version,
          scheduleResolution: {
            impactToken: impact.impactToken,
            uncovered: { action: 'CANCEL' },
            ...resolution,
          },
        },
        randomUUID(),
      );
    const refused = s.problem(await call({}), 409, 'WARNINGS_UNACKNOWLEDGED');
    expect((refused as { undeliverable?: { count: number } }).undeliverable?.count).toBe(1);
    expect(await notices(w.holder)).toHaveLength(1);
    s.ok(await call({ acknowledgeWarnings: [UNDELIVERABLE] }), 200);
    expect((await notices(w.holder)).map((r) => r.kind)).toEqual([
      'DUTY_PUBLISHED',
      'DUTY_CANCELLED',
    ]);
  });

  // -------------------------------------------------------------------------
  // Read endpoints (S38, S26; P35-16, P35-17)
  // -------------------------------------------------------------------------

  it('13–15: reads follow the current link; IDOR is refused like a missing id; relinking shows the Person’s history', async () => {
    const w = await world();
    const holder = await employeeOf(w.holder);
    const sub = await employeeOf(w.sub);
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await duty(w.subAssignment, d(day + 40));
    await published(admin, w.program, date);
    await published(admin, w.program, d(day + 40));
    const subNotice = (await notices(w.sub))[0];
    if (!subNotice) throw new Error('no notice');
    // IDOR: another Person's id and a random id get the same 404; nothing changes.
    const idor = s.problem(
      await s.call(holder, 'post', `/me/notifications/${subNotice.id}/read`, {}),
      404,
      'NOT_FOUND',
    );
    const missing = s.problem(
      await s.call(holder, 'post', `/me/notifications/${randomUUID()}/read`, {}),
      404,
      'NOT_FOUND',
    );
    expect(idor.detail).toBe(missing.detail);
    expect(
      (await prisma.notification.findUniqueOrThrow({ where: { id: subNotice.id } })).readAt,
    ).toBeNull();
    // Control: the owner of the notice can read it.
    expect(
      notificationSchema.parse(
        s.ok(await s.call(sub, 'post', `/me/notifications/${subNotice.id}/read`, {}), 200).body,
      ).readAt,
    ).not.toBeNull();
    expect((await list(holder)).items.map((n) => n.id)).not.toContain(subNotice.id);
    // Unlink the holder's account: the same session now finds no Person (404, not linked).
    s.ok(await links.unlinkCall(owner, w.holder, holder.user.id), 200);
    s.problem(await s.call(holder, 'get', '/me/notifications'), 404, 'NOT_FOUND');
    // A new account linked to the holder sees the holder's earlier notices (S38).
    const newer = await employeeOf(w.holder);
    expect((await list(newer)).items.map((n) => n.kind)).toEqual(['DUTY_PUBLISHED']);
    expect((await notices(w.holder))[0]?.occurrenceId).toBe(o.id);
    // The old account relinked to the substitute sees only the substitute's.
    s.ok(await links.unlinkCall(owner, w.sub, sub.user.id), 200);
    await links.link(owner, holder.user.id, w.sub);
    const relinked = { user: holder.user, session: await signIn(app, holder.user) };
    expect((await list(relinked)).items.map((n) => n.id)).toEqual(
      (await notices(w.sub)).map((n) => n.id).reverse(),
    );
  });

  it('16: concurrent read and read-all are safe and keep the first read time', async () => {
    const w = await world();
    const holder = await employeeOf(w.holder);
    const dates = [nextDay(), nextDay(), nextDay()];
    for (const date of dates) await duty(w.holderAssignment, date);
    for (const date of dates) await published(admin, w.program, date);
    const ids = (await notices(w.holder)).map((n) => n.id);
    expect(ids).toHaveLength(3);
    const results = await Promise.all([
      ...ids.map((id) => s.call(holder, 'post', `/me/notifications/${id}/read`, {})),
      s.call(holder, 'post', '/me/notifications/read-all', {}),
      s.call(holder, 'post', '/me/notifications/read-all', {}),
      ...ids.map((id) => s.call(holder, 'post', `/me/notifications/${id}/read`, {})),
    ]);
    for (const r of results) expect(r.status).toBe(200);
    const first = (await notices(w.holder)).map((n) => n.readAt?.toISOString());
    expect(first.every((t) => t !== undefined)).toBe(true);
    const totals = readAllNotificationsResponseSchema.parse(
      s.ok(await s.call(holder, 'post', '/me/notifications/read-all', {}), 200).body,
    );
    expect(totals).toEqual({ marked: 0, unreadCount: 0 });
    s.ok(await s.call(holder, 'post', `/me/notifications/${ids[0]}/read`, {}), 200);
    expect((await notices(w.holder)).map((n) => n.readAt?.toISOString())).toEqual(first);
    // The database keeps the read time and the rest of the row (direct SQL included).
    await expect(
      prisma.$executeRaw`UPDATE notifications SET read_at = now() + interval '1 hour' WHERE id = ${ids[0]}::uuid`,
    ).rejects.toThrow(/read time is kept/);
    await expect(
      prisma.$executeRaw`UPDATE notifications SET recipient_person_id = ${w.sub}::uuid WHERE id = ${ids[0]}::uuid`,
    ).rejects.toThrow(/immutable/);
    await expect(
      prisma.$executeRaw`DELETE FROM notifications WHERE id = ${ids[0]}::uuid`,
    ).rejects.toThrow(/never deleted/);
  });

  it('17: read notices older than 180 days are hidden, never deleted; unread ones stay', async () => {
    const w = await world();
    const holder = await employeeOf(w.holder);
    const a = nextDay();
    const b = nextDay();
    await duty(w.holderAssignment, a);
    await duty(w.holderAssignment, b);
    await published(admin, w.program, a);
    await published(admin, w.program, b);
    const [first] = await notices(w.holder);
    if (!first) throw new Error('no notice');
    s.ok(await s.call(holder, 'post', `/me/notifications/${first.id}/read`, {}), 200);
    // An app whose clock is 181 days later (same database).
    const clock = new ManualClock(Date.now() + 181 * 86_400_000);
    const later = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    try {
      const l = scheduleClient(later);
      const actor = { user: holder.user, session: await signIn(later, holder.user) };
      const res = notificationListResponseSchema.parse(
        l.ok(await l.call(actor, 'get', '/me/notifications'), 200).body,
      );
      expect(res.items.map((n) => n.id)).not.toContain(first.id);
      expect(res.items).toHaveLength(1);
      expect(res.unreadCount).toBe(1);
    } finally {
      await later.close();
    }
    expect(await prisma.notification.count({ where: { id: first.id } })).toBe(1);
  });

  // -------------------------------------------------------------------------
  // /me/schedule (S20) and expected work (§14.1, R12.3)
  // -------------------------------------------------------------------------

  it('/me/schedule: published only; covered by / covering for display names; minors withheld; no reason or pay', async () => {
    const w = await world({ subMinor: true });
    const holder = await employeeOf(w.holder);
    const sub = await employeeOf(w.sub);
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await duty(w.holderAssignment, nextDay()); // a draft: never shown
    await published(owner, w.program, date);
    // The substitute is a minor: only an organization-wide read_minors holder arranges it.
    const q = await request(
      o.id,
      {
        releaseState: 'RELEASED',
        localStartTime: '08:30',
        localEndTime: '11:00',
      },
      owner,
    );
    await cover(
      q.id,
      {
        substituteAssignmentId: w.subAssignment,
        localStartTime: '08:30',
        localEndTime: '10:00',
      },
      owner,
    );
    await published(owner, w.program, date);
    const mine = myScheduleResponseSchema.parse(
      s.ok(await s.call(holder, 'get', `/me/schedule?from=${date}&to=${d(day + 1)}`), 200).body,
    );
    expect(mine.items).toHaveLength(1);
    const item = mine.items[0];
    expect(item).toMatchObject({ role: 'ORIGINAL', occurrenceId: o.id, label: null });
    expect(item?.expected.map((i) => `${i.localStartTime}-${i.localEndTime}`)).toEqual([
      '11:00-15:30',
    ]);
    expect(item?.released.map((i) => `${i.localStartTime}-${i.localEndTime}`)).toEqual([
      '10:00-11:00',
    ]);
    // The substitute is a minor: the holder (no read_minors) does not learn the name.
    expect(item?.coveredBy).toMatchObject([{ by: { displayName: null, withheld: true } }]);
    const covering = myScheduleResponseSchema.parse(
      s.ok(await s.call(sub, 'get', `/me/schedule?from=${date}&to=${date}`), 200).body,
    );
    expect(covering.items).toMatchObject([
      { role: 'COVERAGE', occurrenceId: o.id, coveringFor: { withheld: false } },
    ]);
    expect(covering.items[0]?.interval.localStartTime).toBe('08:30');
    expect(JSON.stringify([mine, covering])).not.toMatch(/ILLNESS|medical|SEPARATELY_PAID|reason/i);
    // A pending (unpublished) change does not appear.
    s.ok(
      await s.call(admin, 'patch', `/schedules/occurrences/${o.id}`, {
        version: await s.version('occurrence', o.id),
        localStartTime: '08:30',
        localEndTime: '16:00',
        reason: 'Synthetic pending change',
      }),
      200,
    );
    const still = myScheduleResponseSchema.parse(
      s.ok(await s.call(holder, 'get', `/me/schedule?from=${date}&to=${date}`), 200).body,
    );
    expect(still.items[0]?.interval.localEndTime).toBe('15:30');
    // Range limit (93 days), with a valid control above.
    s.problem(
      await s.call(holder, 'get', `/me/schedule?from=${d(0)}&to=${d(93)}`),
      400,
      'VALIDATION_FAILED',
    );
    // An unlinked account: 404.
    const unlinked = await actorWith(app, ['EMPLOYEE']);
    s.problem(
      await s.call(unlinked, 'get', `/me/schedule?from=${date}&to=${date}`),
      404,
      'NOT_FOUND',
    );
  });

  it('18–23: holder minus published releases; EXPLORING keeps the holder; partial and multiple coverage; UNCOVERED; pending changes ignored', async () => {
    const w = await world();
    const sub2Person = await person();
    const se2 = await s.engagement(owner, sub2Person, {
      kind: 'TEMPORARY_PAID',
      startDate: d(-30),
    });
    const sub2 = (
      await s.assignment(owner, se2.id, {
        positionId: teacher,
        programId: w.program,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    expect(spans((await seg(admin, w.holder, date)).items)).toEqual(['ORIGINAL:08:30-15:30']);
    const exploring = await request(o.id, {
      releaseState: 'EXPLORING',
      localStartTime: '08:30',
      localEndTime: '12:00',
    });
    let r = await seg(admin, w.holder, date);
    expect(spans(r.items)).toEqual(['ORIGINAL:08:30-15:30']);
    expect(r.items[0]?.coverSought).toBe(true);
    expect(r.coverSoughtDisclosed).toBe(true);
    s.ok(
      await s.call(admin, 'post', `/schedules/coverage-requirements/${exploring.id}/withdraw`, {
        version: (
          await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: exploring.id } })
        ).version,
        reason: 'Synthetic: no longer exploring',
      }),
      200,
    );
    const q = await request(o.id, {
      releaseState: 'RELEASED',
      localStartTime: '08:30',
      localEndTime: '13:00',
    });
    const c1 = await cover(q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '10:00',
    });
    await cover(q.id, {
      substituteAssignmentId: sub2,
      localStartTime: '11:00',
      localEndTime: '12:00',
    });
    // Not yet published: unchanged.
    expect(spans((await seg(admin, w.holder, date)).items)).toEqual(['ORIGINAL:08:30-15:30']);
    await published(admin, w.program, date);
    r = await seg(admin, w.holder, date);
    expect(spans(r.items)).toEqual([
      'UNCOVERED:10:00-11:00',
      'UNCOVERED:12:00-13:00',
      'ORIGINAL:13:00-15:30',
    ]);
    const uncovered = r.items.filter((i) => i.role === 'UNCOVERED');
    for (const u of uncovered) expect(u).toMatchObject({ personId: null, assignmentId: null });
    expect(r.items.find((i) => i.role === 'ORIGINAL')).toMatchObject({
      personId: w.holder,
      assignmentId: w.holderAssignment,
      occurrenceId: o.id,
      occurrenceRevision: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } }))
        .publishedRevision,
      dutyGroupId: null,
      localDate: date,
      overlapAuthorizationIds: [],
    });
    const subSeg = await seg(admin, w.sub, date);
    expect(subSeg.items).toMatchObject([
      {
        role: 'COVERAGE',
        coverageAssignmentId: c1.id,
        personId: w.sub,
        assignmentId: w.subAssignment,
      },
    ]);
    expect(spans(subSeg.items)).toEqual(['COVERAGE:08:30-10:00']);
    expect(spans((await seg(admin, sub2Person, date)).items)).toEqual(['COVERAGE:11:00-12:00']);
    // A pending change to the duty leaves the published segments alone (SA58).
    s.ok(
      await s.call(admin, 'patch', `/schedules/occurrences/${o.id}`, {
        version: await s.version('occurrence', o.id),
        localStartTime: '08:30',
        localEndTime: '16:30',
        reason: 'Synthetic pending change',
      }),
      200,
    );
    expect(spans((await seg(admin, w.holder, date)).items)).toEqual(spans(r.items));
  });

  it('24: authorized overlaps carry the authorization id, only where the segment overlaps', async () => {
    const w = await world();
    const masjid = await s.program(owner, `Synthetic Masjid ${uniq()}`);
    const imam = await s.position(owner, `Imam ${uniq()}`);
    const he = await prisma.assignment.findUniqueOrThrow({ where: { id: w.holderAssignment } });
    const second = (
      await s.assignment(owner, he.engagementId, {
        positionId: imam,
        programId: masjid,
        startDate: d(-30),
      })
    ).id;
    const auth = s.ok(
      await s.call(owner, 'post', '/schedules/overlap-authorizations', {
        personId: w.holder,
        assignmentAId: w.holderAssignment < second ? w.holderAssignment : second,
        assignmentBId: w.holderAssignment < second ? second : w.holderAssignment,
        kind: 'STANDING',
        compatibilityStatement: 'Synthetic: the Hifdh class is held in the school library',
        reason: 'Synthetic approval',
      }),
      201,
    ).body as { id: string };
    const date = nextDay();
    await duty(w.holderAssignment, date, '08:30', '15:30');
    await duty(second, date, '11:00', '13:00');
    await duty(second, date, '16:00', '17:00');
    await published(admin, w.program, date);
    await published(admin, masjid, date);
    const r = await seg(owner, w.holder, date);
    expect(
      r.items.map((i) => [`${local(i.startAt)}-${local(i.endAt)}`, i.overlapAuthorizationIds]),
    ).toEqual([
      ['08:30-15:30', [auth.id]],
      ['11:00-13:00', [auth.id]],
      ['16:00-17:00', []],
    ]);
    // Security review M1: a reader of the school program only (the masjid side hidden) sees the
    // school segment, without the authorization id that would reveal the hidden concurrent duty.
    const readerRole = await customRole(app, 'Overlap reader', ['schedules.read'], ['PROGRAM']);
    const reader = await scopedActor(app, 'Synthetic Reader', readerRole, 'PROGRAM', w.program);
    const scoped = await seg(reader, w.holder, date);
    expect(
      scoped.items.map((i) => [`${local(i.startAt)}-${local(i.endAt)}`, i.overlapAuthorizationIds]),
    ).toEqual([['08:30-15:30', []]]);
    // Control: the same reader also granted the masjid program sees the id on both sides.
    await grantRole(app, reader.user.id, { id: readerRole }, 'PROGRAM', { scopeId: masjid });
    const both = await seg(reader, w.holder, date);
    expect(
      both.items.map((i) => [`${local(i.startAt)}-${local(i.endAt)}`, i.overlapAuthorizationIds]),
    ).toEqual([
      ['08:30-15:30', [auth.id]],
      ['11:00-13:00', [auth.id]],
      ['16:00-17:00', []],
    ]);
  });

  it('25: overnight and DST: half-open instants, attribution to the start date', async () => {
    const w = await world();
    // 2027-03-14 02:00 America/Toronto: clocks go forward (a 22:00–06:00 duty lasts 7 h).
    const date = '2027-03-13';
    await s.duty(owner, {
      assignmentId: w.holderAssignment,
      localDate: date,
      localStartTime: '22:00',
      localEndTime: '06:00',
      endDayOffset: 1,
    });
    await published(admin, w.program, date);
    const r = await seg(admin, w.holder, date);
    expect(r.items).toHaveLength(1);
    const [only] = r.items;
    expect(only?.localDate).toBe(date);
    expect(only?.startAt).toBe('2027-03-14T03:00:00.000Z');
    expect(only?.endAt).toBe('2027-03-14T10:00:00.000Z');
    // The next day's segments do not include it (attribution, not overlap).
    expect((await seg(admin, w.holder, '2027-03-14')).items).toEqual([]);
  });

  it('26–27: per-assignment visibility, age protection, 404 for hidden Persons, the 31-day limit', async () => {
    const w = await world();
    const minorWorld = await world({ holderMinor: true });
    const date = nextDay();
    await duty(w.holderAssignment, date);
    await duty(minorWorld.holderAssignment, date);
    await published(admin, w.program, date);
    // The holder is a minor: an admin without read_minors could not publish it (withheld).
    await published(owner, minorWorld.program, date);
    const readerRole = await customRole(app, 'Segment reader', ['schedules.read'], ['PROGRAM']);
    const reader = await scopedActor(app, 'Synthetic Reader', readerRole, 'PROGRAM', w.program);
    // Control: the reader sees the program's segments (published state only, no working
    // access: coverSought is not disclosed).
    const own = await seg(reader, w.holder, date);
    expect(own.items).toHaveLength(1);
    expect(own.coverSoughtDisclosed).toBe(false);
    // Another program's Person: 404, like a missing one.
    const other = s.problem(
      await segments(reader, minorWorld.sub, date, date, 404),
      404,
      'NOT_FOUND',
    );
    const absent = s.problem(
      await segments(reader, randomUUID(), date, date, 404),
      404,
      'NOT_FOUND',
    );
    expect(other.detail).toBe(absent.detail);
    // An age-protected holder: the admin without read_minors sees nothing (404).
    s.problem(await segments(admin, minorWorld.holder, date, date, 404), 404, 'NOT_FOUND');
    expect((await seg(owner, minorWorld.holder, date)).items).toHaveLength(1);
    // 31 days at most (inclusive), with a valid control.
    expect((await segments(admin, w.holder, d(0), d(30), 200)).status).toBe(200);
    s.problem(await segments(admin, w.holder, d(0), d(31), 400), 400, 'VALIDATION_FAILED');
  });

  it('28: ending the holder with ATTRIBUTE_TO_SUBSTITUTE keeps published state consistent', async () => {
    const w = await world();
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    const q = await request(o.id, { releaseState: 'RELEASED' });
    await cover(q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    await published(admin, w.program, date);
    const impact = scheduleImpactPreviewSchema.parse(
      s.ok(
        await s.call(
          owner,
          'get',
          `/assignments/${w.holderAssignment}/schedule-impact?change=END&date=${d(1)}`,
        ),
        200,
      ).body,
    );
    s.ok(
      await s.call(
        owner,
        'post',
        `/assignments/${w.holderAssignment}/end`,
        {
          endDate: d(1),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
          version: await assignmentVersion(app, w.holderAssignment),
          scheduleResolution: {
            impactToken: impact.impactToken,
            fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' },
            acknowledgeWarnings: [UNDELIVERABLE],
          },
        },
        randomUUID(),
      ),
      200,
    );
    expect((await seg(owner, w.holder, date)).items).toEqual([]);
    const subSeg = await seg(owner, w.sub, date);
    expect(spans(subSeg.items)).toEqual(['ORIGINAL:08:30-15:30']);
    expect(subSeg.items[0]?.assignmentId).toBe(w.subAssignment);
    // Notices: the holder's cancellation; the substitute's released coverage and new duty.
    expect((await notices(w.holder)).map((n) => n.kind)).toEqual([
      'DUTY_PUBLISHED',
      'DUTY_COVERED',
      'DUTY_CANCELLED',
    ]);
    expect((await notices(w.sub)).map((n) => n.kind).sort()).toEqual(
      ['COVERAGE_ASSIGNED', 'COVERAGE_RELEASED', 'DUTY_PUBLISHED'].sort(),
    );
  });

  it('30: the publication audit holds counts only; the notice row has no content', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    const pub = await published(admin, w.program, date);
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'schedule.published', subjectId: pub.id },
    });
    expect(event.details).toMatchObject({ notifications: 1, undeliverableRecipients: 1 });
    expect(JSON.stringify(event.details)).not.toContain(w.holder);
    expect(JSON.stringify(event.details)).not.toMatch(/Synthetic Notice/);
  });

  it('notification inserts are bound to their publication and subject (direct SQL)', async () => {
    const w = await world();
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    const pub = await published(admin, w.program, date);
    const insert = (
      recipient: string,
      subjectType: string,
      subjectId: string,
      publicationId: string,
    ) =>
      prisma.$executeRaw`
        INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type,
          subject_id, occurrence_id, local_date, publication_id)
        VALUES (${randomUUID()}::uuid, ${recipient}::uuid, 'DELIVERABLE', 'DUTY_CHANGED',
          ${subjectType}::notification_subject_type, ${subjectId}::uuid, ${o.id}::uuid,
          ${date}::date, ${publicationId}::uuid)`;
    // Another Person as the recipient of the holder's duty.
    await expect(insert(w.sub, 'OCCURRENCE', o.id, pub.id)).rejects.toThrow(/goes to the duty/);
    // A publication that did not publish this duty.
    const otherDate = nextDay();
    await duty(w.subAssignment, otherDate);
    const otherPub = await published(admin, w.program, otherDate);
    await expect(insert(w.holder, 'OCCURRENCE', o.id, otherPub.id)).rejects.toThrow(
      /did not publish/,
    );
    // Control: a second notice of the same publication and subject is a duplicate.
    await expect(insert(w.holder, 'OCCURRENCE', o.id, pub.id)).rejects.toThrow(/unique|duplicate/i);
  });

  it('security review L3: a coverage notice kind follows the published change; created_at and read_at are set by the database', async () => {
    const w = await world();
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    const q = await request(o.id, {
      releaseState: 'RELEASED',
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    const c = await cover(q.id, {
      substituteAssignmentId: w.subAssignment,
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    await published(admin, w.program, date);
    // A publication with no notice for this coverage: another day's, given (inside a transaction
    // that is rolled back) an ADDED item for the coverage.
    const otherDate = nextDay();
    await duty(w.holderAssignment, otherDate);
    const otherPub = await published(admin, w.program, otherDate);
    const cov = await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: c.id } });
    const ROLLBACK = new Error('rollback');
    const attempt = (kind: string, forged: boolean) =>
      prisma
        .$transaction(async (tx) => {
          await tx.$executeRaw`
            INSERT INTO schedule_publication_items (publication_id, subject_type, subject_id,
              subject_revision, program_id, change)
            VALUES (${otherPub.id}::uuid, 'COVERAGE', ${c.id}::uuid,
              ${cov.publishedRevision}::int, ${w.program}::uuid, 'ADDED')`;
          const id = randomUUID();
          await tx.$executeRaw`
            INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type,
              subject_id, occurrence_id, local_date, publication_id, created_at, read_at)
            VALUES (${id}::uuid, ${w.sub}::uuid, 'DELIVERABLE', ${kind}::notification_kind,
              'COVERAGE', ${c.id}::uuid, ${o.id}::uuid, ${date}::date, ${otherPub.id}::uuid,
              '2000-01-01T00:00:00Z'::timestamptz,
              ${forged ? '2000-01-02T00:00:00Z' : null}::timestamptz)`;
          const [row] = await tx.$queryRaw<{ created_at: Date; read_at: Date | null }[]>`
            SELECT created_at, read_at FROM notifications WHERE id = ${id}::uuid`;
          throw Object.assign(ROLLBACK, { row });
        })
        .catch((e: unknown) => {
          if (e === ROLLBACK) return (ROLLBACK as Error & { row: unknown }).row;
          throw e;
        });
    // An ADDED coverage announced as released: refused.
    await expect(attempt('COVERAGE_RELEASED', false)).rejects.toThrow(
      /follows the published change/,
    );
    // Control: the matching kind is accepted; the forged times are replaced.
    const row = (await attempt('COVERAGE_ASSIGNED', true)) as {
      created_at: Date;
      read_at: Date | null;
    };
    expect(row.read_at).toBeNull();
    expect(row.created_at.getUTCFullYear()).toBeGreaterThan(2000);
  });

  it('details are withheld once the reader no longer holds schedules.read on their own Person', async () => {
    const w = await world();
    const user = await createTestUser(app, { displayName: 'Synthetic No-Schedule Account' });
    await links.link(owner, user.id, w.holder);
    const reader = { user, session: await signIn(app, user) };
    const date = nextDay();
    await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    const res = await list(reader);
    expect(res.items).toMatchObject([
      { kind: 'DUTY_PUBLISHED', details: null, detailsWithheld: true, link: null },
    ]);
    // Control: with SELF schedules.read the same notice shows its details.
    await grantRole(app, user.id, 'EMPLOYEE');
    expect((await list(reader)).items[0]).toMatchObject({ detailsWithheld: false });
  });

  it('move-future-duties: notifying people without an account needs the acknowledgement', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    await published(admin, w.program, date);
    const he = await prisma.assignment.findUniqueOrThrow({ where: { id: w.holderAssignment } });
    const senior = await s.position(owner, `Senior ${uniq()}`);
    const second = (
      await s.assignment(owner, he.engagementId, {
        positionId: senior,
        programId: w.program,
        startDate: d(-30),
      })
    ).id;
    const move = async (extra: Record<string, unknown>) =>
      s.call(
        owner,
        'post',
        `/schedules/assignments/${w.holderAssignment}/move-future-duties`,
        {
          version: await assignmentVersion(app, w.holderAssignment),
          toAssignmentId: second,
          fromDate: date,
          previewToken: await movePreviewToken(app, owner, w.holderAssignment, second, date),
          reason: 'Synthetic position change',
          ...extra,
        },
        randomUUID(),
      );
    const refused = s.problem(await move({}), 409, 'WARNINGS_UNACKNOWLEDGED');
    expect(refused.publicationWarnings).toEqual([{ code: UNDELIVERABLE, subjectIds: [w.holder] }]);
    expect((await notices(w.holder)).map((n) => n.kind)).toEqual(['DUTY_PUBLISHED']);
    s.ok(await move({ acknowledgeWarnings: [UNDELIVERABLE] }), 200);
    expect((await notices(w.holder)).map((n) => n.kind).sort()).toEqual(
      ['DUTY_CANCELLED', 'DUTY_PUBLISHED', 'DUTY_PUBLISHED'].sort(),
    );
  });

  describe('29: publication racing an account unlink (deterministic barrier)', () => {
    /** Backends parked on a lock, other than the barrier's own. */
    const parked = async (pid: number) =>
      Number(
        (
          await prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(DISTINCT l.pid) AS n FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE NOT l.granted AND l.pid <> ${pid} AND a.wait_event_type = 'Lock'
              AND a.datname = current_database()`
        )[0]?.n ?? 0n,
      );

    async function inOrder(
      sends: (() => Promise<request.Response>)[],
    ): Promise<request.Response[]> {
      const barrier: pg.Client = await connectForRaces();
      try {
        await barrier.query('BEGIN');
        // The access-control lock: publications take it shared, link changes exclusively.
        await barrier.query('SELECT pg_advisory_xact_lock($1::bigint)', [
          ACCESS_CONTROL_LOCK_KEY.toString(),
        ]);
        const pid = (await barrier.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
          ?.pid as number;
        const pending: Promise<request.Response>[] = [];
        for (const [i, send] of sends.entries()) {
          pending.push(send().then((r) => r));
          const deadline = Date.now() + 15_000;
          while ((await parked(pid)) < i + 1) {
            if (Date.now() > deadline) throw new Error('a request never reached the lock');
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
        await barrier.query('COMMIT');
        return await Promise.all(pending);
      } finally {
        await barrier.end();
      }
    }

    for (const order of ['publish-first', 'unlink-first'] as const) {
      it(`${order}: one notice, delivery state as of the publication (3 laps)`, async () => {
        for (let lap = 0; lap < 3; lap++) {
          const w = await world();
          const holder = await employeeOf(w.holder);
          const date = nextDay();
          await duty(w.holderAssignment, date);
          const v = await links.versions(holder.user.id, w.holder);
          const publishCall = () =>
            withPreviewToken(
              s,
              admin,
              ackUndeliverable({ programId: w.program, from: date, to: date }),
            ).then((body) => s.call(admin, 'post', '/schedules/publications', body, randomUUID()));
          const unlinkCall = () =>
            s.call(owner, 'post', `/people/${w.holder}/account-link/remove`, {
              personVersion: v.person,
              userVersion: v.user,
              reason: 'Synthetic unlink',
            });
          const [first, second] = await inOrder(
            order === 'publish-first' ? [publishCall, unlinkCall] : [unlinkCall, publishCall],
          );
          const [pub, unlink] = order === 'publish-first' ? [first, second] : [second, first];
          expect(unlink?.status).toBe(200);
          if (order === 'unlink-first') {
            // Batch 3.6 (G7): the publication was reviewed while the holder still had an account;
            // the unlink made a recipient undeliverable, so the reviewed preview is stale and
            // nothing is published or notified. Reviewed again, it publishes.
            s.problem(pub as request.Response, 409, 'PUBLICATION_PREVIEW_STALE');
            expect(await notices(w.holder)).toHaveLength(0);
            await published(admin, w.program, date);
          } else {
            expect(pub?.status).toBe(201);
          }
          const rows = await notices(w.holder);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.deliveryState).toBe(
            order === 'publish-first' ? 'DELIVERABLE' : 'UNDELIVERABLE_AT_CREATION',
          );
          // Either way the old account no longer reads the Person's notices.
          s.problem(await s.call(holder, 'get', '/me/notifications'), 404, 'NOT_FOUND');
        }
      });
    }
  });
});
