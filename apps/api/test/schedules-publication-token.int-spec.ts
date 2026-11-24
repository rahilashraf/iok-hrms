import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  coverageAssignmentSchema,
  coverageRequirementSchema,
  type PublicationPreview,
  publicationPreviewSchema,
  publicationSchema,
  shiftOccurrenceSchema,
} from '@iok/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { canonicalJson } from '../src/scheduling/publication.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { createTestUser } from './support/identity.js';
import { scheduleClient } from './support/schedules.js';
import { connectForRaces } from './support/schedule-sql.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';
import { UNDELIVERABLE } from './support/notifications.js';
import { UNMATCHED_PREVIEW_TOKEN } from './support/publication.js';

/**
 * Phase 3, Batch 3.6 — G7 (security review M1, owner decision 2026-11-16): a publication is
 * bound to the preview the publisher reviewed. The preview returns an opaque token (HMAC of the
 * caller, the program and range and everything the preview showed); `POST
 * /schedules/publications` requires it and recomputes it under the publication locks. Any
 * difference refuses the whole publication (`409 PUBLICATION_PREVIEW_STALE`) and writes
 * nothing. Synthetic data only; the races use database locks as deterministic barriers, never
 * sleeps.
 */
describe('publication preview token (G7, PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let admin: Actor;
  let teacher: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  let day = 30;
  /** A day of its own for each test (the programs are fresh too). */
  const nextDay = () => d((day += 2));

  /** A fresh program with a holder H (EMPLOYMENT) and a supply substitute S. */
  async function world() {
    const program = await s.program(owner, `Synthetic Token ${s.letters()}`);
    const holder = await s.person(owner);
    const sub = await s.person(owner);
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
    return { program, holder, sub, holderAssignment, subAssignment, holderEngagement: he.id };
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '12:00') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const preview = async (actor: Actor, programId: string, from: string, to: string) =>
    publicationPreviewSchema.parse(
      s.ok(
        await s.call(
          actor,
          'get',
          `/schedules/publications/preview?programId=${programId}&from=${from}&to=${to}`,
        ),
        200,
      ).body,
    );

  const publish = (actor: Actor, body: Record<string, unknown>, key: string = randomUUID()) =>
    s.call(actor, 'post', '/schedules/publications', body, key);

  /** The body an interactive publisher sends for a reviewed preview. */
  const bodyFor = (p: PublicationPreview, extra: Record<string, unknown> = {}) => ({
    programId: p.programId,
    from: p.from,
    to: p.to,
    previewToken: p.previewToken,
    acknowledgeWarnings: [...new Set(p.warnings.map((w) => w.code))],
    ...extra,
  });

  const stale = (res: Awaited<ReturnType<typeof publish>>) =>
    s.problem(res, 409, 'PUBLICATION_PREVIEW_STALE');

  /** Nothing of a refused publication was written: no publication, revision or notice. */
  async function nothingPublished(programId: string, occurrenceIds: string[], before: number) {
    expect(await prisma.schedulePublication.count({ where: { programId } })).toBe(before);
    for (const id of occurrenceIds) {
      const o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
      expect(o.publishedRevision).toBeNull();
    }
  }

  const edit = async (actor: Actor, id: string, body: Record<string, unknown>) => {
    const current = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
    return shiftOccurrenceSchema.parse(
      s.ok(
        await s.call(actor, 'patch', `/schedules/occurrences/${id}`, {
          version: current.version,
          reason: 'Synthetic change after the review',
          ...body,
        }),
        200,
      ).body,
    );
  };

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
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    teacher = await s.position(owner, `Teacher ${s.letters()}`);
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  // -------------------------------------------------------------------------
  // The token itself
  // -------------------------------------------------------------------------

  it('a valid preview publishes exactly the reviewed items; the token is opaque', async () => {
    const w = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    const b = await duty(w.subAssignment, date, '13:00', '14:00');
    const p = await preview(admin, w.program, date, date);
    // Opaque: a fixed prefix and two 43-character base64url MACs (Batch 4.5B-1, W2); no id,
    // date or count inside.
    expect(p.previewToken).toMatch(/^pp2\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    for (const leak of [w.program, a.id, b.id, date, w.holder]) {
      expect(p.previewToken).not.toContain(leak);
      expect(p.previewToken).not.toContain(Buffer.from(leak).toString('base64url').slice(0, 8));
    }
    // Deterministic: the same state gives the same token; another caller gets another one.
    expect((await preview(admin, w.program, date, date)).previewToken).toBe(p.previewToken);
    expect((await preview(owner, w.program, date, date)).previewToken).not.toBe(p.previewToken);
    const pub = publicationSchema.parse(s.ok(await publish(admin, bodyFor(p)), 201).body);
    expect(pub.items.map((i) => i.subjectId).sort()).toEqual([a.id, b.id].sort());
    // Each reviewed (working) revision is published, recorded as its PUBLISHED revision.
    expect(pub.items.map((i) => i.change)).toEqual(['ADDED', 'ADDED']);
    for (const id of [a.id, b.id]) {
      const o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
      expect(o.publishedRevision).toBe(o.revision);
    }
  });

  it('a missing or malformed token is invalid (400); one matching nothing is stale (409)', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    const base = {
      programId: w.program,
      from: date,
      to: date,
      acknowledgeWarnings: [UNDELIVERABLE],
    };
    for (const previewToken of [undefined, '', 'pp1.short', `pp2.${'A'.repeat(43)}`, 42]) {
      const body = s.problem(
        await publish(admin, { ...base, ...(previewToken === undefined ? {} : { previewToken }) }),
        400,
        'VALIDATION_FAILED',
      );
      expect(body.errors?.map((e) => e.path)).toContain('previewToken');
    }
    const before = await prisma.schedulePublication.count({ where: { programId: w.program } });
    stale(await publish(admin, { ...base, previewToken: UNMATCHED_PREVIEW_TOKEN }));
    expect(await prisma.schedulePublication.count({ where: { programId: w.program } })).toBe(
      before,
    );
  });

  it('a token is bound to its program, its date range and its caller', async () => {
    const w = await world();
    const v = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    await duty(v.holderAssignment, date);
    const p = await preview(admin, w.program, date, date);
    // Another program (even with the same kind of pending set).
    stale(await publish(admin, bodyFor(p, { programId: v.program })));
    // Another range containing exactly the same pending items.
    stale(await publish(admin, bodyFor(p, { to: addDays(date, 1) })));
    stale(await publish(admin, bodyFor(p, { from: addDays(date, -1) })));
    // Another caller with the same authority.
    stale(await publish(owner, bodyFor(p)));
    await nothingPublished(w.program, [a.id], 0);
    s.ok(await publish(admin, bodyFor(p)), 201);
  });

  // -------------------------------------------------------------------------
  // Changes after the review
  // -------------------------------------------------------------------------

  it('a changed revision of a reviewed duty is stale, and the refusal writes nothing', async () => {
    const w = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    const p = await preview(admin, w.program, date, date);
    await edit(owner, a.id, { localEndTime: '13:00' });
    const res = await publish(admin, bodyFor(p));
    const problem = stale(res);
    // The refusal names no item, value or count (nothing private beyond the code).
    expect(Object.keys(problem).sort()).toEqual(
      ['code', 'correlationId', 'detail', 'instance', 'status', 'title', 'type'].sort(),
    );
    await nothingPublished(w.program, [a.id], 0);
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'schedule.publication.preview_stale',
          outcome: 'DENIED',
          subjectId: w.program,
        },
      }),
    ).toBe(1);
    // The refreshed preview shows the new revision and publishes it.
    const again = await preview(admin, w.program, date, date);
    expect(again.added.map((i) => [i.subjectId, i.revision])).toEqual([[a.id, 2]]);
    const pub = publicationSchema.parse(s.ok(await publish(admin, bodyFor(again)), 201).body);
    expect(pub.items.map((x) => x.subjectId)).toEqual([a.id]);
  });

  it('a duty added after the review is stale (it is never published unseen)', async () => {
    const w = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    const p = await preview(admin, w.program, date, date);
    const late = await duty(w.subAssignment, date, '13:00', '14:00');
    stale(await publish(admin, bodyFor(p)));
    // Narrowing to the reviewed duty does not help: the reviewed set itself changed.
    stale(await publish(admin, bodyFor(p, { occurrenceIds: [a.id] })));
    await nothingPublished(w.program, [a.id, late.id], 0);
  });

  it('a reviewed duty cancelled or discarded after the review is stale', async () => {
    const w = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    const b = await duty(w.subAssignment, date, '13:00', '14:00');
    const p = await preview(admin, w.program, date, date);
    // A never-published draft cancelled: it leaves the pending set.
    const cur = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: b.id } });
    s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${b.id}/cancel`, {
        version: cur.version,
        reasonCategory: 'SCHEDULE_CHANGE',
        reason: 'Synthetic cancellation after the review',
      }),
      200,
    );
    stale(await publish(admin, bodyFor(p)));
    await nothingPublished(w.program, [a.id], 0);
    // Publish what is pending now, then change and discard: the discard is stale too.
    s.ok(await publish(admin, bodyFor(await preview(admin, w.program, date, date))), 201);
    await edit(owner, a.id, { localEndTime: '12:30' });
    const q = await preview(admin, w.program, date, date);
    expect(q.changed.map((i) => i.subjectId)).toEqual([a.id]);
    const v = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: a.id } });
    s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${a.id}/discard-change`, {
        version: v.version,
        reason: 'Synthetic discard after the review',
      }),
      200,
    );
    stale(await publish(admin, bodyFor(q)));
    expect((await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: a.id } })).revision).toBe(
      v.revision + 1,
    );
  });

  it('a coverage request or substitute coverage changed after the review is stale', async () => {
    const w = await world();
    const date = nextDay();
    const o = await duty(w.holderAssignment, date);
    s.ok(await publish(admin, bodyFor(await preview(admin, w.program, date, date))), 201);
    // A released request with a DRAFT substitute: pending, reviewed.
    const q = coverageRequirementSchema.parse(
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
          reasonCategory: 'TRAINING',
          releaseState: 'RELEASED',
        }),
        201,
      ).body,
    );
    const p = await preview(admin, w.program, date, date);
    expect(p.added.map((i) => i.subjectType)).toEqual(['COVERAGE_REQUIREMENT']);
    // A substitute drafted after the review: the reviewed set changed.
    const c = coverageAssignmentSchema.parse(
      s.ok(
        await s.call(owner, 'post', `/schedules/coverage-requirements/${q.id}/assignments`, {
          payArrangement: 'SEPARATELY_PAID',
          substituteAssignmentId: w.subAssignment,
          localStartTime: '09:00',
          localEndTime: '12:00',
        }),
        201,
      ).body,
    );
    stale(await publish(admin, bodyFor(p)));
    // Reviewed with the substitute; then the substitute's interval changes (its revision).
    const p2 = await preview(admin, w.program, date, date);
    expect(p2.added.map((i) => i.subjectType).sort()).toEqual(['COVERAGE', 'COVERAGE_REQUIREMENT']);
    s.ok(
      await s.call(owner, 'post', `/schedules/coverage-assignments/${c.id}/cancel`, {
        version: c.version,
        reason: 'Synthetic: the substitute is no longer needed',
      }),
      200,
    );
    stale(await publish(admin, bodyFor(p2)));
    expect(
      await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: q.id } }),
    ).toMatchObject({
      publishedRevision: null,
    });
    // The request itself changing (withdrawn) after a review is stale as well.
    const p3 = await preview(admin, w.program, date, date);
    const qv = await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: q.id } });
    s.ok(
      await s.call(owner, 'post', `/schedules/coverage-requirements/${q.id}/withdraw`, {
        version: qv.version,
        reason: 'Synthetic: back at work',
      }),
      200,
    );
    stale(await publish(admin, bodyFor(p3)));
  });

  it('a warning or eligibility finding that changes after the review is stale, though no duty changed', async () => {
    const w = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    const p = await preview(admin, w.program, date, date);
    // The holder has no account: the undeliverable-recipient warning names them.
    expect(p.warnings).toContainEqual({ code: UNDELIVERABLE, subjectIds: [w.holder] });
    // An account is linked to the holder after the review: that warning goes away.
    const account = await createTestUser(app, { displayName: 'Synthetic Holder Account' });
    await prisma.user.update({ where: { id: account.id }, data: { personId: w.holder } });
    stale(await publish(admin, bodyFor(p)));
    await nothingPublished(w.program, [a.id], 0);
    const q = await preview(admin, w.program, date, date);
    expect(q.warnings.map((x) => x.code)).not.toContain(UNDELIVERABLE);
    // An advisory requirement for the program after the review: a new eligibility finding (shown
    // before enforcement is active, R11.4) makes the reviewed preview stale as well.
    const type = (
      s.ok(
        await s.call(owner, 'post', '/organization/qualification-types', {
          name: `Synthetic check ${s.letters()}`,
          requiresExpiry: false,
        }),
        201,
      ).body as { id: string }
    ).id;
    s.ok(
      await s.call(owner, 'post', '/organization/eligibility-requirements', {
        qualificationTypeId: type,
        programId: w.program,
        startDate: d(-60),
        enforcement: 'ADVISORY',
      }),
      201,
    );
    stale(await publish(admin, bodyFor(q)));
    const r = await preview(admin, w.program, date, date);
    expect(r.eligibility).toContainEqual(
      expect.objectContaining({ occurrenceId: a.id, enforcement: 'ADVISORY', outcome: 'UNMET' }),
    );
    // Reviewed with the finding, it publishes (the advisory tier only warns once enforcement is
    // active, which this shared database never is).
    s.ok(await publish(admin, bodyFor(r)), 201);
  });

  it('changes outside the reviewed program or range leave the token valid', async () => {
    const w = await world();
    const v = await world();
    const date = nextDay();
    const a = await duty(w.holderAssignment, date);
    const p = await preview(admin, w.program, date, date);
    // Another program, the same day; and the same program on the next day.
    await duty(v.holderAssignment, date);
    const later = await duty(w.holderAssignment, addDays(date, 1));
    const pub = publicationSchema.parse(s.ok(await publish(admin, bodyFor(p)), 201).body);
    expect(pub.items.map((i) => i.subjectId)).toEqual([a.id]);
    expect(
      (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: later.id } }))
        .publishedRevision,
    ).toBeNull();
  });

  it('G7 re-review L1: a narrowed publication cannot acknowledge a warning subject the preview never showed', async () => {
    // Person P holds two assignments in one program, at two locations, under a standing overlap
    // authorization. Duty x (assignment 1) is published 09:00–12:00 and then moved to 14:00–
    // 15:00 (pending). Duty y (assignment 2, 11:00–13:00) is added. The full preview shows no
    // overlap (x's working time is used); publishing only y would overlap x's published time.
    const w = await world();
    const helper = await s.position(owner, `Helper ${s.letters()}`);
    const second = (
      await s.assignment(owner, w.holderEngagement, {
        positionId: helper,
        programId: w.program,
        startDate: d(-30),
      })
    ).id;
    const main = await s.location(owner);
    const annex = await s.location(owner);
    for (const loc of [main, annex]) {
      s.ok(
        await s.call(owner, 'post', `/organization/programs/${w.program}/work-locations`, {
          workLocationId: loc,
          startDate: d(-1),
        }),
        201,
      );
    }
    s.ok(
      await s.call(owner, 'post', '/schedules/overlap-authorizations', {
        personId: w.holder,
        assignmentAId: w.holderAssignment,
        assignmentBId: second,
        kind: 'STANDING',
        compatibilityStatement: 'Synthetic: compatible duties.',
        reason: 'Synthetic standing approval',
      }),
      201,
    );
    const date = nextDay();
    const x = await s.duty(owner, {
      assignmentId: w.holderAssignment,
      localDate: date,
      localStartTime: '09:00',
      localEndTime: '12:00',
      workLocationId: main,
    });
    s.ok(await publish(admin, bodyFor(await preview(admin, w.program, date, date))), 201);
    await edit(owner, x.id, { localStartTime: '14:00', localEndTime: '15:00' });
    const y = await s.duty(owner, {
      assignmentId: second,
      localDate: date,
      localStartTime: '11:00',
      localEndTime: '13:00',
      workLocationId: annex,
    });
    const p = await preview(admin, w.program, date, date);
    expect(p.warnings.map((v) => v.code)).not.toContain('OVERLAP_DIFFERENT_LOCATIONS');
    // Acknowledging the code in advance does not cover a subject that was never shown.
    const narrowed = stale(
      await publish(
        admin,
        bodyFor(p, {
          occurrenceIds: [y.id],
          acknowledgeWarnings: [UNDELIVERABLE, 'OVERLAP_DIFFERENT_LOCATIONS'],
        }),
      ),
    );
    expect(narrowed.detail).toMatch(/publish the whole set/);
    expect(
      (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: y.id } })).publishedRevision,
    ).toBeNull();
    // The whole reviewed set publishes (no overlap at the working times).
    s.ok(await publish(admin, bodyFor(p)), 201);
  });

  // -------------------------------------------------------------------------
  // Replays and idempotency
  // -------------------------------------------------------------------------

  it('a replay with the same key returns the stored publication; the spent token is stale with a new key', async () => {
    const w = await world();
    const date = nextDay();
    await duty(w.holderAssignment, date);
    const p = await preview(admin, w.program, date, date);
    const key = randomUUID();
    const first = s.ok(await publish(admin, bodyFor(p), key), 201);
    const again = s.ok(await publish(admin, bodyFor(p), key), 201);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    // The same token under a new key: the reviewed set is no longer pending.
    stale(await publish(admin, bodyFor(p)));
    // The same key with another token is a different request (idempotency conflict).
    const q = await preview(admin, w.program, date, date);
    s.problem(await publish(admin, bodyFor(q), key), 409, 'CONFLICT');
    expect(await prisma.schedulePublication.count({ where: { programId: w.program } })).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Authorization, self-involvement and acknowledgements still apply
  // -------------------------------------------------------------------------

  it('a valid token never bypasses authorization, self-involvement or acknowledgements', async () => {
    const w = await world();
    const date = nextDay();
    const own = await duty(w.holderAssignment, date);
    const other = await duty(w.subAssignment, date, '13:00', '14:00');
    // A program publisher whose grant is revoked after the preview.
    const role = await customRole(
      app,
      'Token publisher',
      ['schedules.read', 'schedules.publish', 'schedules.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    const publisher = await scopedActor(
      app,
      'Synthetic Token Publisher',
      role,
      'PROGRAM',
      w.program,
    );
    const pp = await preview(publisher, w.program, date, date);
    const grant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: publisher.user.id, revokedAt: null },
    });
    s.ok(
      await s.call(owner, 'post', `/access/grants/${grant.id}/revoke`, {
        reason: 'Synthetic revocation after the preview',
      }),
      200,
    );
    s.problem(await publish(publisher, bodyFor(pp)), 403, 'FORBIDDEN');
    // Self-involvement: the Admin is linked to the holder; the token is current, the
    // publication is still blocked unless the caller's own items are excluded.
    await prisma.user.update({ where: { id: admin.user.id }, data: { personId: w.holder } });
    try {
      const p = await preview(admin, w.program, date, date);
      expect(p.blocking).toContainEqual({
        code: 'SELF_INVOLVED',
        subjectType: 'OCCURRENCE',
        subjectId: own.id,
      });
      s.problem(await publish(admin, bodyFor(p)), 422, 'PUBLICATION_BLOCKED');
      // Warnings are acknowledged by the publisher, never by the token.
      s.problem(
        await publish(admin, bodyFor(p, { acknowledgeWarnings: [], excludeSelfInvolved: true })),
        409,
        'WARNINGS_UNACKNOWLEDGED',
      );
      const pub = publicationSchema.parse(
        s.ok(await publish(admin, bodyFor(p, { excludeSelfInvolved: true })), 201).body,
      );
      expect(pub.items.map((i) => i.subjectId)).toEqual([other.id]);
    } finally {
      await prisma.user.update({ where: { id: admin.user.id }, data: { personId: null } });
    }
  });

  // -------------------------------------------------------------------------
  // Deterministic races (database locks as barriers; no sleeps)
  // -------------------------------------------------------------------------

  /**
   * Hold the program's timetable lock (taken by the publication after its access and program
   * locks, before it reads the pending set), start the publication, and run `change` once the
   * publication is waiting for that lock. Then release it and return the publication's answer.
   */
  async function publishAround(
    c: pg.Client,
    programId: string,
    body: Record<string, unknown>,
    change: () => Promise<unknown>,
  ) {
    await c.query('BEGIN');
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `timetable:${programId}`,
    ]);
    // Supertest sends a request only when it is awaited or `then` is called: start it now.
    const pending = publish(admin, body).then((res) => res);
    // Wait (by condition) until the publication's backend is queued on the advisory lock.
    for (;;) {
      const r = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
        [`timetable:${programId}`],
      );
      if (Number(r.rows[0]?.n) > 0) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await change();
    await c.query('COMMIT');
    return pending;
  }

  it('a change committed while the publication waits for its locks is caught under the locks', async () => {
    const c = await connectForRaces();
    try {
      const w = await world();
      const date = nextDay();
      const a = await duty(w.holderAssignment, date);
      const p = await preview(admin, w.program, date, date);
      const res = await publishAround(c, w.program, bodyFor(p), () =>
        edit(owner, a.id, { localEndTime: '13:30' }),
      );
      stale(res);
      await nothingPublished(w.program, [a.id], 0);
      // The same race with a change elsewhere publishes normally.
      const v = await world();
      const q = await preview(admin, w.program, date, date);
      const ok = await publishAround(c, w.program, bodyFor(q), () =>
        duty(v.holderAssignment, date),
      );
      const pub = publicationSchema.parse(s.ok(ok, 201).body);
      expect(pub.items.map((x) => x.subjectId)).toEqual([a.id]);
    } finally {
      await c.end();
    }
  });

  it('G7 re-review L2: a change committed after the publication read the pending set, while it waits for a duty lock, is caught by the final re-read', async () => {
    const c = await connectForRaces();
    try {
      const w = await world();
      const date = nextDay();
      const a = await duty(w.holderAssignment, date);
      const p = await preview(admin, w.program, date, date);
      // Hold the duty's row lock: the publication reads the pending set first (it is in it),
      // then waits here, before its final re-read.
      await c.query('BEGIN');
      await c.query('SELECT id FROM shift_occurrences WHERE id = $1 FOR UPDATE', [a.id]);
      const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      const pending = publish(admin, bodyFor(p)).then((res) => res);
      for (;;) {
        // Re-review I-c: exactly a backend blocked by this client's lock (the publication).
        const r = await c.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))`,
          [pid],
        );
        if (Number(r.rows[0]?.n) > 0) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      // Committed now (it takes no lock the publication holds): an advisory requirement for
      // the program gives the reviewed duty a new eligibility finding.
      const type = (
        s.ok(
          await s.call(owner, 'post', '/organization/qualification-types', {
            name: `Synthetic race check ${s.letters()}`,
            requiresExpiry: false,
          }),
          201,
        ).body as { id: string }
      ).id;
      s.ok(
        await s.call(owner, 'post', '/organization/eligibility-requirements', {
          qualificationTypeId: type,
          programId: w.program,
          startDate: d(-60),
          enforcement: 'ADVISORY',
        }),
        201,
      );
      await c.query('COMMIT');
      stale(await pending);
      await nothingPublished(w.program, [a.id], 0);
    } finally {
      await c.end();
    }
  });

  it('a duty added while the publication waits is caught, and nothing is published', async () => {
    const c = await connectForRaces();
    try {
      const w = await world();
      const date = nextDay();
      const a = await duty(w.holderAssignment, date);
      const p = await preview(admin, w.program, date, date);
      let late = '';
      const res = await publishAround(c, w.program, bodyFor(p), async () => {
        late = (await duty(w.subAssignment, date, '13:00', '14:00')).id;
      });
      stale(res);
      await nothingPublished(w.program, [a.id, late], 0);
    } finally {
      await c.end();
    }
  });

  // -------------------------------------------------------------------------
  // Canonical form (unit level)
  // -------------------------------------------------------------------------

  it('the canonical form ignores key and element order but nothing else', () => {
    expect(canonicalJson({ b: [2, 1], a: { y: 1, x: [{ q: 1, p: 2 }] } })).toBe(
      canonicalJson({ a: { x: [{ p: 2, q: 1 }], y: 1 }, b: [1, 2] }),
    );
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [1, 2, 2] }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: '1' }));
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
    expect(canonicalJson({ a: undefined })).toBe(canonicalJson({}));
  });
});
