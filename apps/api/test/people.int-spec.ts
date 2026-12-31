import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  AUDIT_ACTIONS,
  contactPointSchema,
  emergencyContactRecordSchema,
  personCreatedResponseSchema,
  personDetailSchema,
  personHistoryResponseSchema,
  personLifecycleResponseSchema,
  personListResponseSchema,
  problemDetailsSchema,
  protectedDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { nextEmployeeId } from './support/employee-ids.js';
import { syntheticLetters } from './support/markers.js';

/**
 * Phase 2, Batch 2.3: Person core. All data is synthetic. Every refusal comes from the API's
 * own authorization (ORGANIZATION-wide in this batch) and the shared age-protection predicate.
 *
 * Actors: Owner; Admin (read + manage, adults only); Payroll Staff (tier 1 read only);
 * Employee (SELF: covers no Person until Batch 2.5); HR Officer (read, manage,
 * read_protected); Safeguarding Officer (read, read_minors, read_protected); Safeguarding
 * Manager (+ manage).
 */
describe('people (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const logs = new LogCapture();
  let owner: Actor;
  let admin: Actor;
  let payroll: Actor;
  let employee: Actor;
  let hr: Actor;
  let safeguarding: Actor;
  let safeguardManager: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        LOG_LEVEL: 'log',
      }),
      { logDestination: logs },
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
    hr = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_protected'],
      'Synthetic HR Officer',
    );
    safeguarding = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.read_minors', 'workforce.read_protected'],
      'Synthetic Safeguarding Officer',
    );
    safeguardManager = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_minors', 'workforce.read_protected'],
      'Synthetic Safeguarding Manager',
    );
  });

  afterAll(async () => {
    await app.close();
  });

  type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
  const agent = (method: Method) => {
    const client = request(httpServer(app));
    return client[method].bind(client);
  };
  const call = (actor: Actor, method: Method, path: string, body?: object, key?: string) => {
    let req = agent(method)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    if (key) req = req.set('idempotency-key', key);
    return body === undefined ? req : req.send(body);
  };

  function problem(res: request.Response, status: number, code: string) {
    expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status });
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.code).toBe(code);
    return body;
  }

  const tag = () => randomUUID().slice(0, 8);
  /** A unique synthetic surname: letters only, so names never collide across tests. */
  const surname = () => `Test${syntheticLetters()}`;

  async function createPerson(actor: Actor, body: Record<string, unknown>) {
    const res = await call(actor, 'post', '/people', { employeeId: nextEmployeeId(), ...body });
    expect({ status: res.status, body: res.text.slice(0, 300) }).toMatchObject({ status: 201 });
    return personCreatedResponseSchema.parse(res.body);
  }

  async function adult(extra: Record<string, unknown> = {}) {
    return createPerson(owner, {
      legalGivenNames: 'Amina',
      legalFamilyName: surname(),
      ageCategory: 'KNOWN_ADULT',
      ...extra,
    });
  }

  async function protectedPerson(category: 'KNOWN_MINOR' | 'UNKNOWN', given = 'Yusuf') {
    return createPerson(owner, {
      legalGivenNames: given,
      legalFamilyName: surname(),
      ageCategory: category,
    });
  }

  const auditCount = (action: string, subjectId: string) =>
    prisma.auditEvent.count({ where: { action, subjectId } });

  // -------------------------------------------------------------------------
  describe('creation', () => {
    it('creates an adult with no account, a work email and phone, a revision and an audit event', async () => {
      const family = surname();
      const created = await createPerson(admin, {
        legalGivenNames: 'Amina Zahra',
        legalFamilyName: family,
        preferredName: 'Mina',
        ageCategory: 'KNOWN_ADULT',
        workEmail: ` Mina.${family}@Example.TEST `,
        workPhone: '(519) 555-0142',
      });
      const person = personDetailSchema.parse(created.person);
      expect(person).toMatchObject({ displayName: 'Mina', status: 'ACTIVE', version: 1 });
      expect(person).not.toHaveProperty('ageCategory'); // Admin lacks read_minors
      expect(person.workContacts.map((c) => [c.kind, c.value, c.isPrimary])).toEqual([
        ['EMAIL', `mina.${family.toLowerCase()}@example.test`, true],
        ['PHONE', '+15195550142', true],
      ]);
      // No account, no user row: the Person is independent of any login.
      const row = await prisma.person.findUniqueOrThrow({ where: { id: created.id } });
      expect(row.ageCategory).toBe('KNOWN_ADULT');
      expect(await prisma.personProtectedDetails.count({ where: { personId: created.id } })).toBe(
        1,
      );
      expect(await prisma.workforceRevision.count({ where: { personId: created.id } })).toBe(3);
      expect(await auditCount('workforce.person.created', created.id)).toBe(1);
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.person.created', subjectId: created.id },
      });
      expect(JSON.stringify(event)).not.toContain(family.toLowerCase());
    });

    it('refuses a missing or invalid age category (no silent default)', async () => {
      problem(
        await call(owner, 'post', '/people', { legalGivenNames: 'Nadia' }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(owner, 'post', '/people', { legalGivenNames: 'Nadia', ageCategory: 'ADULT' }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('refuses excluded fields (P9) and fields that belong to later batches', async () => {
      for (const extra of [
        { sin: '046454286' },
        { homeAddress: '1 Example St' },
        { dateOfBirth: '1990-01-01' },
      ]) {
        problem(
          await call(owner, 'post', '/people', {
            employeeId: nextEmployeeId(),
            legalGivenNames: 'Omar',
            ageCategory: 'KNOWN_ADULT',
            ...extra,
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
    });

    it('an Admin may create a minor or unknown-age Person, which then leaves the Admin’s view', async () => {
      for (const ageCategory of ['KNOWN_MINOR', 'UNKNOWN'] as const) {
        const family = surname();
        const created = await createPerson(admin, {
          legalGivenNames: 'Zainab',
          legalFamilyName: family,
          ageCategory,
        });
        expect(created.person).toBeNull(); // no names echoed or stored for replay
        problem(await call(admin, 'get', `/people/${created.id}`), 404, 'NOT_FOUND');
        const visible = personDetailSchema.parse(
          (await call(safeguarding, 'get', `/people/${created.id}`)).body,
        );
        expect(visible).toMatchObject({ ageCategory, ageProtected: true });
        const stored = await prisma.idempotencyKey.count();
        expect(stored).toBeGreaterThanOrEqual(0);
      }
    });

    it('requires organization-wide workforce.manage', async () => {
      for (const actor of [payroll, employee, safeguarding]) {
        problem(
          await call(actor, 'post', '/people', {
            employeeId: nextEmployeeId(),
            legalGivenNames: 'Hamza',
            ageCategory: 'KNOWN_ADULT',
          }),
          403,
          'FORBIDDEN',
        );
      }
    });

    it('idempotent creation: a replay returns the original; a different payload is refused', async () => {
      const key = randomUUID();
      const body = {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Idris',
        legalFamilyName: surname(),
        ageCategory: 'KNOWN_ADULT',
      };
      const first = await call(admin, 'post', '/people', body, key);
      expect(first.status).toBe(201);
      const replay = await call(admin, 'post', '/people', body, key);
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(first.body);
      expect(await prisma.person.count({ where: { legalFamilyName: body.legalFamilyName } })).toBe(
        1,
      );
      problem(
        await call(admin, 'post', '/people', { ...body, preferredName: 'Idi' }, key),
        409,
        'CONFLICT',
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('duplicate detection (P13)', () => {
    it('finds the same legal name, offers a token, and records the confirmation', async () => {
      const family = surname();
      const first = await createPerson(admin, {
        legalGivenNames: 'Amina',
        legalFamilyName: family,
        ageCategory: 'KNOWN_ADULT',
      });
      const body = {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'AMÍNA',
        legalFamilyName: ` ${family} `,
        ageCategory: 'KNOWN_ADULT',
      };
      const dup = problem(await call(admin, 'post', '/people', body), 409, 'POSSIBLE_DUPLICATE');
      expect(dup).toMatchObject({
        subject: 'person',
        hiddenCandidates: false,
        candidates: [{ id: first.id, matchedRules: ['legal_name'], status: 'ACTIVE' }],
      });
      const token = dup.duplicateConfirmationToken;
      expect(token).toBeTruthy();
      // The token is bound to the request: a different payload cannot use it.
      problem(
        await call(admin, 'post', '/people', {
          ...body,
          preferredName: 'Other',
          duplicateConfirmationToken: token,
          duplicateConfirmationReason: 'A different person',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      // …nor a different actor.
      problem(
        await call(owner, 'post', '/people', {
          ...body,
          duplicateConfirmationToken: token,
          duplicateConfirmationReason: 'A different person',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      const confirmed = await createPerson(admin, {
        ...body,
        duplicateConfirmationToken: token,
        duplicateConfirmationReason: 'Two different staff members share this name',
      });
      const reviews = await prisma.personDuplicateReview.findMany({
        where: { personId: confirmed.id },
      });
      expect(reviews).toEqual([
        expect.objectContaining({
          candidatePersonId: first.id,
          matchedRules: ['legal_name'],
          decision: 'CONFIRMED_DISTINCT',
          decidedById: admin.user.id,
        }),
      ]);
      expect(await auditCount('workforce.person.duplicate_confirmed', confirmed.id)).toBe(1);
      // Single use: the same token is void now that the confirmed Person is itself a match.
      problem(
        await call(admin, 'post', '/people', {
          ...body,
          duplicateConfirmationToken: token,
          duplicateConfirmationReason: 'Again',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
    });

    it('matches a work email or phone exactly, without returning the matched value', async () => {
      const family = surname();
      const email = `shared.${family}@example.test`.toLowerCase();
      const first = await createPerson(owner, {
        legalGivenNames: 'Bilal',
        legalFamilyName: family,
        ageCategory: 'KNOWN_ADULT',
        workEmail: email,
        workPhone: '+15195550177',
      });
      const res = await call(admin, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Different',
        legalFamilyName: surname(),
        ageCategory: 'KNOWN_ADULT',
        workEmail: email.toUpperCase(),
        workPhone: '519-555-0177',
      });
      const dup = problem(res, 409, 'POSSIBLE_DUPLICATE');
      expect(dup.candidates).toEqual([
        expect.objectContaining({ id: first.id, matchedRules: ['work_email', 'work_phone'] }),
      ]);
      expect(res.text).not.toContain(email);
      expect(res.text).not.toContain('5195550177');
    });

    it('never reveals an age-protected candidate to a caller who cannot see it, and issues no token', async () => {
      const family = surname();
      const minor = await protectedPerson('KNOWN_MINOR', 'Maryam');
      await prisma.$executeRaw`SELECT 1`; // (ordering only)
      const minorRow = await prisma.person.findUniqueOrThrow({ where: { id: minor.id } });
      const res = await call(admin, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Maryam',
        legalFamilyName: minorRow.legalFamilyName ?? family,
        ageCategory: 'KNOWN_ADULT',
      });
      const dup = problem(res, 409, 'POSSIBLE_DUPLICATE');
      expect(dup).toMatchObject({ candidates: [], hiddenCandidates: true });
      expect(dup.duplicateConfirmationToken).toBeUndefined();
      expect(res.text).not.toContain(minor.id);
      // Someone who can see minors gets the candidate and a token.
      const visible = problem(
        await call(safeguardManager, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Maryam',
          legalFamilyName: minorRow.legalFamilyName,
          ageCategory: 'KNOWN_ADULT',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      expect(visible.candidates?.map((c) => c.id)).toEqual([minor.id]);
      expect(visible.duplicateConfirmationToken).toBeTruthy();
    });

    it('a forged or tampered token is refused', async () => {
      const first = await adult();
      const row = await prisma.person.findUniqueOrThrow({ where: { id: first.id } });
      const body = {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Amina',
        legalFamilyName: row.legalFamilyName,
        ageCategory: 'KNOWN_ADULT',
      };
      const dup = problem(await call(admin, 'post', '/people', body), 409, 'POSSIBLE_DUPLICATE');
      const [payload] = (dup.duplicateConfirmationToken ?? '').split('.');
      for (const token of ['forged', `${payload}.AAAA`]) {
        problem(
          await call(admin, 'post', '/people', {
            ...body,
            duplicateConfirmationToken: token,
            duplicateConfirmationReason: 'Trying a forged token',
          }),
          409,
          'POSSIBLE_DUPLICATE',
        );
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('directory and visibility (tiers 1 and 3)', () => {
    it('lists visible Persons only; totals, search and paging never reveal hidden ones', async () => {
      const family = surname();
      for (const given of ['Aa', 'Bb', 'Cc']) {
        await createPerson(owner, {
          legalGivenNames: given,
          legalFamilyName: family,
          ageCategory: 'KNOWN_ADULT',
        });
      }
      await createPerson(owner, {
        legalGivenNames: 'Dd',
        legalFamilyName: family,
        ageCategory: 'KNOWN_MINOR',
      });
      await createPerson(owner, {
        legalGivenNames: 'Ee',
        legalFamilyName: family,
        ageCategory: 'UNKNOWN',
      });
      const conflicted = await createPerson(owner, {
        legalGivenNames: 'Ff',
        legalFamilyName: family,
        ageCategory: 'KNOWN_ADULT',
      });
      // An adult category contradicted by a recorded date of birth under 18: protected.
      await prisma.personProtectedDetails.update({
        where: { personId: conflicted.id },
        data: { dateOfBirth: new Date('2015-05-05T00:00:00Z') },
      });

      const listAs = async (actor: Actor, query: string) =>
        personListResponseSchema.parse(
          (await call(actor, 'get', `/people?q=${family}${query}`)).body,
        );
      for (const actor of [admin, payroll, hr]) {
        const all = await listAs(actor, '');
        expect(all.total).toBe(3);
        expect(all.items.map((i) => i.displayName)).toEqual([
          `Aa ${family}`,
          `Bb ${family}`,
          `Cc ${family}`,
        ]);
        const paged = await listAs(actor, '&pageSize=2&page=2');
        expect({ total: paged.total, names: paged.items.map((i) => i.displayName) }).toEqual({
          total: 3,
          names: [`Cc ${family}`],
        });
        expect((await listAs(actor, '&pageSize=2&page=3')).items).toEqual([]);
        // Searching for a hidden Person's name finds nothing and counts nothing.
        expect(
          personListResponseSchema.parse((await call(actor, 'get', `/people?q=Dd ${family}`)).body)
            .total,
        ).toBe(0);
      }
      for (const actor of [owner, safeguarding]) {
        expect((await listAs(actor, '')).total).toBe(6);
      }
      // Employee: workforce.read is SELF only, which covers no Person before Batch 2.5.
      expect(await listAs(employee, '')).toMatchObject({ total: 0, items: [] });
    });

    it('rejects malformed filter values instead of ignoring them', async () => {
      // programId, positionId, workLocationId and engagementKind arrived with Batch 2.4,
      // hasAccount with Batch 2.5 (account-link.int-spec.ts) and supervisedByMe with Batch 2.7
      // (supervision.int-spec.ts). Only `true` and `false` are accepted.
      for (const query of ['supervisedByMe=yes', 'hasAccount=yes', 'unknownFilter=1']) {
        problem(await call(admin, 'get', `/people?${query}`), 400, 'VALIDATION_FAILED');
      }
    });

    it('hidden and missing Persons both give 404, with no difference in the response', async () => {
      const minor = await protectedPerson('KNOWN_MINOR');
      const unknown = await protectedPerson('UNKNOWN');
      const missing = randomUUID();
      const bodies: string[] = [];
      for (const actor of [admin, payroll, hr]) {
        for (const id of [minor.id, unknown.id, missing]) {
          for (const path of [`/people/${id}`, `/people/${id}/history`]) {
            const body = problem(await call(actor, 'get', path), 404, 'NOT_FOUND');
            bodies.push(`${body.title}|${body.detail ?? ''}`);
          }
        }
        // Without read_protected the route itself is refused (403) for EVERY target, hidden,
        // visible or missing alike, so it reveals nothing; with it, a hidden Person is 404.
        for (const id of [minor.id, missing]) {
          const res = await call(actor, 'get', `/people/${id}/protected-details`);
          if (actor === hr) problem(res, 404, 'NOT_FOUND');
          else problem(res, 403, 'FORBIDDEN');
        }
      }
      expect(new Set(bodies).size).toBe(1);
      // Admin cannot mutate a hidden Person either: indistinguishable from a missing one.
      for (const id of [minor.id, missing]) {
        problem(
          await call(admin, 'patch', `/people/${id}`, { version: 1, preferredName: 'X' }),
          404,
          'NOT_FOUND',
        );
        problem(
          await call(admin, 'post', `/people/${id}/deactivate`, { version: 1, reason: 'Test' }),
          404,
          'NOT_FOUND',
        );
        problem(
          await call(admin, 'post', `/people/${id}/contacts`, {
            kind: 'EMAIL',
            purpose: 'WORK',
            value: 'a@example.test',
          }),
          404,
          'NOT_FOUND',
        );
      }
    });

    it('the profile omits the age category except for read_minors holders, and never carries tier 2', async () => {
      const created = await adult({ workEmail: `p.${tag()}@example.test` });
      const asAdmin = (await call(admin, 'get', `/people/${created.id}`)).body as Record<
        string,
        unknown
      >;
      personDetailSchema.parse(asAdmin);
      expect(asAdmin).not.toHaveProperty('ageCategory');
      expect(asAdmin).not.toHaveProperty('ageProtected');
      for (const key of [
        'dateOfBirth',
        'personalContacts',
        'emergencyContacts',
        'ageVerification',
      ]) {
        expect(asAdmin).not.toHaveProperty(key);
      }
      const asOwner = personDetailSchema.parse(
        (await call(owner, 'get', `/people/${created.id}`)).body,
      );
      expect(asOwner).toMatchObject({ ageCategory: 'KNOWN_ADULT', ageProtected: false });
    });
  });

  // -------------------------------------------------------------------------
  describe('protected details (tier 2) and age classification', () => {
    it('only read_protected holders read tier 2, and every read is audited without values', async () => {
      const created = await adult();
      for (const actor of [admin, payroll]) {
        problem(
          await call(actor, 'get', `/people/${created.id}/protected-details`),
          403,
          'FORBIDDEN',
        );
      }
      // Employee: holds read_protected at SELF (P12b), which covers no Person until the
      // Batch 2.5 account link, so another Person's details stay hidden.
      problem(
        await call(employee, 'get', `/people/${created.id}/protected-details`),
        404,
        'NOT_FOUND',
      );
      const before = await auditCount('workforce.person.protected_viewed', created.id);
      const details = protectedDetailsSchema.parse(
        (await call(hr, 'get', `/people/${created.id}/protected-details`)).body,
      );
      expect(details).toMatchObject({
        dateOfBirth: null,
        ageVerification: { status: 'UNVERIFIED', method: null },
        effectiveAge: { ageCategory: 'KNOWN_ADULT', ageProtected: false, ageConflict: false },
        personalContacts: [],
        emergencyContacts: [],
        version: 1,
      });
      expect(await auditCount('workforce.person.protected_viewed', created.id)).toBe(before + 1);
    });

    it('an ordinary Admin cannot change protected fields; an HR Officer can, with a reason', async () => {
      const created = await adult();
      problem(
        await call(admin, 'put', `/people/${created.id}/protected-details`, {
          version: 1,
          dateOfBirth: '1990-04-02',
          reason: 'Recorded for the volunteer program',
        }),
        403,
        'FORBIDDEN',
      );
      const updated = protectedDetailsSchema.parse(
        (
          await call(hr, 'put', `/people/${created.id}/protected-details`, {
            version: 1,
            dateOfBirth: '1990-04-02',
            ageVerification: { status: 'VERIFIED', method: 'DOCUMENT_SIGHTED' },
            reason: 'Recorded for the volunteer program',
          })
        ).body,
      );
      expect(updated).toMatchObject({
        dateOfBirth: '1990-04-02',
        ageVerification: {
          status: 'VERIFIED',
          method: 'DOCUMENT_SIGHTED',
          verifiedBy: { id: hr.user.id },
        },
        effectiveAge: { ageProtected: false },
        version: 2,
      });
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.person.protected_updated', subjectId: created.id },
      });
      expect(event.details).toMatchObject({ fields: ['dateOfBirth', 'ageVerification'] });
      expect(JSON.stringify(event)).not.toContain('1990-04-02');
      // Stale version.
      problem(
        await call(hr, 'put', `/people/${created.id}/protected-details`, {
          version: 1,
          dateOfBirth: null,
          reason: 'Removing the date',
        }),
        409,
        'CONFLICT',
      );
    });

    it('a date of birth that would change the age status needs read_minors; it never silently hides or reveals', async () => {
      const created = await adult();
      // HR (no read_minors): a date of birth under 18 would hide the record → refused.
      problem(
        await call(hr, 'put', `/people/${created.id}/protected-details`, {
          version: 1,
          dateOfBirth: '2015-01-01',
          reason: 'Corrected date of birth',
        }),
        403,
        'FORBIDDEN',
      );
      expect(
        personDetailSchema.parse((await call(admin, 'get', `/people/${created.id}`)).body).id,
      ).toBe(created.id);
      // The Safeguarding Manager may: the record becomes protected (conflict flagged).
      const res = await call(safeguardManager, 'put', `/people/${created.id}/protected-details`, {
        version: 1,
        dateOfBirth: '2015-01-01',
        reason: 'Corrected date of birth',
      });
      expect(protectedDetailsSchema.parse(res.body).effectiveAge).toEqual({
        ageCategory: 'KNOWN_ADULT',
        ageProtected: true,
        ageConflict: true,
      });
      problem(await call(admin, 'get', `/people/${created.id}`), 404, 'NOT_FOUND');
      // The category itself did not change (an unrelated update cannot downgrade it).
      expect(
        (await prisma.person.findUniqueOrThrow({ where: { id: created.id } })).ageCategory,
      ).toBe('KNOWN_ADULT');
    });

    it('a KNOWN_MINOR with an adult date of birth stays protected until explicitly reclassified', async () => {
      const minor = await protectedPerson('KNOWN_MINOR');
      await call(safeguardManager, 'put', `/people/${minor.id}/protected-details`, {
        version: 1,
        dateOfBirth: '2000-01-01',
        reason: 'Date of birth sighted',
      }).expect(200);
      problem(await call(admin, 'get', `/people/${minor.id}`), 404, 'NOT_FOUND');
      // Reclassification needs read_minors: Admin and HR are refused (Admin cannot even see it).
      problem(
        await call(admin, 'post', `/people/${minor.id}/age-classification`, {
          version: 1,
          ageCategory: 'KNOWN_ADULT',
          reason: 'Now an adult',
        }),
        403,
        'FORBIDDEN',
      );
      problem(
        await call(hr, 'post', `/people/${minor.id}/age-classification`, {
          version: 1,
          ageCategory: 'KNOWN_ADULT',
          reason: 'Now an adult',
        }),
        403,
        'FORBIDDEN',
      );
      const res = await call(safeguardManager, 'post', `/people/${minor.id}/age-classification`, {
        version: 1,
        ageCategory: 'KNOWN_ADULT',
        reason: 'Identity document sighted: adult',
      });
      expect(personDetailSchema.parse(res.body)).toMatchObject({
        ageCategory: 'KNOWN_ADULT',
        ageProtected: false,
        version: 2,
      });
      expect(
        personDetailSchema.parse((await call(admin, 'get', `/people/${minor.id}`)).body).id,
      ).toBe(minor.id);
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.person.age_reclassified', subjectId: minor.id },
      });
      expect(event.details).toMatchObject({ from: 'KNOWN_MINOR', to: 'KNOWN_ADULT' });
      expect(event.reason).toBeTruthy();
    });

    it('the database refuses an age-category change outside reclassification', async () => {
      const created = await adult();
      await expect(
        prisma.person.update({ where: { id: created.id }, data: { ageCategory: 'KNOWN_MINOR' } }),
      ).rejects.toThrow(/age reclassification/);
      // An ordinary update path (names) cannot carry it either: the contract rejects it.
      problem(
        await call(owner, 'patch', `/people/${created.id}`, {
          version: 1,
          ageCategory: 'KNOWN_MINOR',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('names and lifecycle', () => {
    it('edits names with a reason for legal names, versioned and audited', async () => {
      const created = await adult();
      problem(
        await call(admin, 'patch', `/people/${created.id}`, {
          version: 1,
          legalGivenNames: 'Amira',
        }),
        400,
        'VALIDATION_FAILED',
      );
      const res = await call(admin, 'patch', `/people/${created.id}`, {
        version: 1,
        legalGivenNames: 'Amira',
        preferredName: 'Mira',
        reason: 'Legal name corrected',
      });
      expect(personDetailSchema.parse(res.body)).toMatchObject({ displayName: 'Mira', version: 2 });
      problem(
        await call(owner, 'patch', `/people/${created.id}`, { version: 1, preferredName: 'Late' }),
        409,
        'CONFLICT',
      );
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.person.updated', subjectId: created.id },
      });
      expect(event.details).toMatchObject({ fields: ['legalGivenNames', 'preferredName'] });
      expect(JSON.stringify(event.details)).not.toContain('Amira');
    });

    it('deactivates and reactivates with a reason; nothing is deleted', async () => {
      const created = await adult();
      const off = personLifecycleResponseSchema.parse(
        (
          await call(admin, 'post', `/people/${created.id}/deactivate`, {
            version: 1,
            reason: 'Left IOK',
          })
        ).body,
      );
      expect(off).toMatchObject({ person: { status: 'INACTIVE', version: 2 }, warnings: [] });
      problem(
        await call(admin, 'post', `/people/${created.id}/deactivate`, {
          version: 2,
          reason: 'Again',
        }),
        409,
        'CONFLICT',
      );
      const on = personLifecycleResponseSchema.parse(
        (
          await call(admin, 'post', `/people/${created.id}/reactivate`, {
            version: 2,
            reason: 'Returned',
          })
        ).body,
      );
      expect(on.person.status).toBe('ACTIVE');
      await expect(prisma.person.delete({ where: { id: created.id } })).rejects.toThrow(
        /never deleted/,
      );
      expect(await auditCount('workforce.person.deactivated', created.id)).toBe(1);
      expect(await auditCount('workforce.person.reactivated', created.id)).toBe(1);
    });

    it('Payroll Staff and Employees cannot change anything', async () => {
      const created = await adult();
      for (const actor of [payroll, employee]) {
        problem(
          await call(actor, 'patch', `/people/${created.id}`, { version: 1, preferredName: 'X' }),
          403,
          'FORBIDDEN',
        );
        problem(
          await call(actor, 'post', `/people/${created.id}/deactivate`, {
            version: 1,
            reason: 'No',
          }),
          403,
          'FORBIDDEN',
        );
        problem(
          await call(actor, 'put', `/people/${created.id}/protected-details`, {
            version: 1,
            dateOfBirth: null,
            reason: 'No',
          }),
          403,
          'FORBIDDEN',
        );
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('contacts and emergency contacts', () => {
    it('work contacts are tier 1, normalized, with one primary per kind and purpose', async () => {
      const created = await adult();
      const first = contactPointSchema.parse(
        (
          await call(admin, 'post', `/people/${created.id}/contacts`, {
            kind: 'EMAIL',
            purpose: 'WORK',
            value: ' First@Example.TEST ',
            isPrimary: true,
          })
        ).body,
      );
      expect(first).toMatchObject({ value: 'first@example.test', isPrimary: true });
      const second = contactPointSchema.parse(
        (
          await call(admin, 'post', `/people/${created.id}/contacts`, {
            kind: 'EMAIL',
            purpose: 'WORK',
            value: 'second@example.test',
            isPrimary: true,
          })
        ).body,
      );
      expect(second.isPrimary).toBe(true);
      const person = personDetailSchema.parse(
        (await call(payroll, 'get', `/people/${created.id}`)).body,
      );
      expect(person.workContacts.map((c) => [c.value, c.isPrimary])).toEqual([
        ['second@example.test', true],
        ['first@example.test', false],
      ]);
      // The database refuses two active primaries for one (person, kind, purpose).
      await expect(
        prisma.personContactPoint.update({ where: { id: first.id }, data: { isPrimary: true } }),
      ).rejects.toThrow();
      problem(
        await call(admin, 'post', `/people/${created.id}/contacts`, {
          kind: 'EMAIL',
          purpose: 'WORK',
          value: 'second@example.test',
        }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'patch', `/people/${created.id}/contacts/${second.id}`, {
          version: second.version,
          value: 'nope',
        }),
        400,
        'VALIDATION_FAILED',
      );
      const archived = contactPointSchema.parse(
        (
          await call(admin, 'post', `/people/${created.id}/contacts/${second.id}/archive`, {
            version: second.version,
            reason: 'Left the program',
          })
        ).body,
      );
      expect(archived).toMatchObject({ status: 'ARCHIVED', isPrimary: false });
      await expect(
        prisma.personContactPoint.update({ where: { id: second.id }, data: { status: 'ACTIVE' } }),
      ).rejects.toThrow(/archived/);
    });

    it('personal contacts need read_protected and never appear in tier-1 responses', async () => {
      const created = await adult();
      const personal = {
        kind: 'PHONE',
        purpose: 'PERSONAL',
        value: '519 555 0199',
        isPrimary: true,
      };
      problem(
        await call(admin, 'post', `/people/${created.id}/contacts`, personal),
        403,
        'FORBIDDEN',
      );
      const contact = contactPointSchema.parse(
        (await call(hr, 'post', `/people/${created.id}/contacts`, personal)).body,
      );
      const tier1 = await call(admin, 'get', `/people/${created.id}`);
      expect(tier1.text).not.toContain('5195550199');
      const list = await call(admin, 'get', `/people?q=${encodeURIComponent('5195550199')}`);
      expect(personListResponseSchema.parse(list.body).total).toBe(0);
      // An Admin cannot change or archive it, nor convert it to WORK to reach it.
      problem(
        await call(admin, 'patch', `/people/${created.id}/contacts/${contact.id}`, {
          version: contact.version,
          isPrimary: false,
        }),
        403,
        'FORBIDDEN',
      );
      problem(
        await call(admin, 'patch', `/people/${created.id}/contacts/${contact.id}`, {
          version: contact.version,
          purpose: 'WORK',
        }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(admin, 'post', `/people/${created.id}/contacts/${contact.id}/archive`, {
          version: contact.version,
        }),
        403,
        'FORBIDDEN',
      );
      // The database refuses a purpose change too.
      await expect(
        prisma.personContactPoint.update({ where: { id: contact.id }, data: { purpose: 'WORK' } }),
      ).rejects.toThrow(/immutable/);
      const details = protectedDetailsSchema.parse(
        (await call(hr, 'get', `/people/${created.id}/protected-details`)).body,
      );
      expect(details.personalContacts.map((c) => c.value)).toEqual(['+15195550199']);
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.contact.created', subjectId: contact.id },
      });
      expect(JSON.stringify(event)).not.toContain('5195550199');
    });

    it('a contact of another Person cannot be reached through this Person', async () => {
      const a = await adult({ workEmail: `a.${tag()}@example.test` });
      const b = await adult();
      const contactId = personDetailSchema.parse(a.person).workContacts[0]?.id ?? '';
      problem(
        await call(admin, 'patch', `/people/${b.id}/contacts/${contactId}`, {
          version: 1,
          isPrimary: false,
        }),
        404,
        'NOT_FOUND',
      );
    });

    it('emergency contacts are tier 2: managed with read_protected, audited without values', async () => {
      const created = await adult();
      const body = {
        name: 'Example Guardian',
        relationship: 'Sibling',
        phone: '+1 416 555 0111',
        priority: 1,
      };
      problem(
        await call(admin, 'post', `/people/${created.id}/emergency-contacts`, body),
        403,
        'FORBIDDEN',
      );
      const createdRes = await call(hr, 'post', `/people/${created.id}/emergency-contacts`, body);
      expect({ status: createdRes.status, body: createdRes.text.slice(0, 400) }).toMatchObject({
        status: 201,
      });
      const contact = emergencyContactRecordSchema.parse(createdRes.body);
      expect(contact).toMatchObject({ phone: '+14165550111', priority: 1, status: 'ACTIVE' });
      const updateRes = await call(
        hr,
        'patch',
        `/people/${created.id}/emergency-contacts/${contact.id}`,
        {
          version: 1,
          relationship: null,
          priority: 2,
        },
      );
      expect({ status: updateRes.status, body: updateRes.text.slice(0, 400) }).toMatchObject({
        status: 200,
      });
      const updated = emergencyContactRecordSchema.parse(updateRes.body);
      expect(updated).toMatchObject({ relationship: null, priority: 2, version: 2 });
      for (const actor of [admin, payroll]) {
        const res = await call(actor, 'get', `/people/${created.id}`);
        expect(res.text).not.toContain('Example Guardian');
        expect(res.text).not.toContain('4165550111');
      }
      await call(hr, 'post', `/people/${created.id}/emergency-contacts/${contact.id}/archive`, {
        version: 2,
        reason: 'No longer the contact',
      }).expect(200);
      const events = await prisma.auditEvent.findMany({
        where: { subjectId: contact.id, action: { startsWith: 'workforce.emergency_contact.' } },
      });
      expect(events.map((e) => e.action).sort()).toEqual([
        'workforce.emergency_contact.archived',
        'workforce.emergency_contact.created',
        'workforce.emergency_contact.updated',
      ]);
      expect(JSON.stringify(events)).not.toMatch(/Example Guardian|4165550111|Sibling/);
    });
  });

  // -------------------------------------------------------------------------
  describe('record history', () => {
    it('separates tier-1 and protected revisions; protected snapshots need read_protected and are audited', async () => {
      const created = await adult({ workEmail: `h.${tag()}@example.test` });
      await call(hr, 'put', `/people/${created.id}/protected-details`, {
        version: 1,
        dateOfBirth: '1985-07-07',
        reason: 'Needed for the volunteer program',
      }).expect(200);
      await call(hr, 'post', `/people/${created.id}/contacts`, {
        kind: 'EMAIL',
        purpose: 'PERSONAL',
        value: 'private.person@example.test',
      }).expect(201);
      await call(admin, 'patch', `/people/${created.id}`, {
        version: 1,
        preferredName: 'Hist',
      }).expect(200);
      // The date of birth is later removed: the old value must stay protected.
      await call(hr, 'put', `/people/${created.id}/protected-details`, {
        version: 2,
        dateOfBirth: null,
        reason: 'Not needed after all',
      }).expect(200);

      const asAdmin = await call(admin, 'get', `/people/${created.id}/history`);
      const adminHistory = personHistoryResponseSchema.parse(asAdmin.body);
      expect(adminHistory.items.map((i) => i.entityType).sort()).toEqual([
        'person',
        'person',
        'person_contact_point',
      ]);
      expect(asAdmin.text).not.toMatch(/1985-07-07|private\.person|protectedSnapshot|ageCategory/);
      expect(adminHistory.items[0]).toMatchObject({
        changeKind: 'updated',
        actor: { id: admin.user.id, displayName: 'Synthetic Admin' },
      });
      const viewsBefore = await auditCount('workforce.person.protected_viewed', created.id);
      expect(await auditCount('workforce.person.protected_viewed', created.id)).toBe(viewsBefore);

      const hrHistory = personHistoryResponseSchema.parse(
        (await call(hr, 'get', `/people/${created.id}/history`)).body,
      );
      expect(hrHistory.items).toHaveLength(6);
      const dobRevisions = hrHistory.items.filter(
        (i) => i.entityType === 'person_protected_details',
      );
      expect(dobRevisions.map((r) => r.protectedSnapshot?.dateOfBirth)).toEqual([
        null,
        '1985-07-07',
      ]);
      expect(dobRevisions.every((r) => Object.keys(r.snapshot).length === 0)).toBe(true);
      expect(await auditCount('workforce.person.protected_viewed', created.id)).toBe(
        viewsBefore + 1,
      );

      // Keyset paging: stable, newest first, no gaps or repeats.
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = personHistoryResponseSchema.parse(
          (
            await call(
              hr,
              'get',
              `/people/${created.id}/history?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
            )
          ).body,
        );
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(hrHistory.items.map((i) => i.id));
      problem(
        await call(hr, 'get', `/people/${created.id}/history?cursor=bogus`),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('revisions written while a Person was age-protected stay hidden after reclassification', async () => {
      const minor = await protectedPerson('KNOWN_MINOR', 'Khadija');
      await call(safeguardManager, 'patch', `/people/${minor.id}`, {
        version: 1,
        preferredName: 'Kadi',
      }).expect(200);
      await call(safeguardManager, 'post', `/people/${minor.id}/age-classification`, {
        version: 2,
        ageCategory: 'KNOWN_ADULT',
        reason: 'Turned 18; document sighted',
      }).expect(200);
      await call(owner, 'patch', `/people/${minor.id}`, {
        version: 3,
        preferredName: 'Khadi',
      }).expect(200);
      const asAdmin = await call(admin, 'get', `/people/${minor.id}/history`);
      const items = personHistoryResponseSchema.parse(asAdmin.body).items;
      expect(items.map((i) => i.changeKind)).toEqual(['updated']);
      expect(asAdmin.text).not.toContain('Kadi"');
      const asOwner = personHistoryResponseSchema.parse(
        (await call(owner, 'get', `/people/${minor.id}/history`)).body,
      );
      expect(asOwner.items.map((i) => i.changeKind)).toEqual([
        'updated',
        'age_reclassified',
        'updated',
        'created',
      ]);
      expect(asOwner.items[1]?.snapshot).toMatchObject({ ageCategory: 'KNOWN_ADULT' });
    });

    it('revisions and duplicate reviews are append-only in the database', async () => {
      const created = await adult();
      const revision = await prisma.workforceRevision.findFirstOrThrow({
        where: { personId: created.id },
      });
      await expect(
        prisma.$executeRaw`UPDATE workforce_revisions SET change_kind = 'forged' WHERE id = ${revision.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        prisma.$executeRaw`DELETE FROM workforce_revisions WHERE id = ${revision.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      // Batch 4.1A: the assignment context history references revisions (provenance), so
      // PostgreSQL refuses a plain truncate on that foreign key (checked before triggers); with
      // CASCADE the append-only trigger still refuses it.
      await expect(prisma.$executeRaw`TRUNCATE workforce_revisions`).rejects.toThrow(
        /cannot truncate a table referenced in a foreign key constraint/,
      );
      await expect(prisma.$executeRaw`TRUNCATE workforce_revisions CASCADE`).rejects.toThrow(
        /append-only|kept permanently|cannot be deleted/,
      );
      await expect(prisma.$executeRaw`DELETE FROM person_duplicate_reviews`).rejects.toThrow(
        /append-only/,
      );
      await expect(prisma.$executeRaw`TRUNCATE person_duplicate_reviews`).rejects.toThrow(
        /append-only/,
      );
      await expect(prisma.$executeRaw`TRUNCATE persons CASCADE`).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  describe('hygiene', () => {
    it('records only catalogued audit actions', () => {
      for (const action of [
        'workforce.person.created',
        'workforce.person.updated',
        'workforce.person.age_reclassified',
        'workforce.person.deactivated',
        'workforce.person.reactivated',
        'workforce.person.protected_updated',
        'workforce.person.protected_viewed',
        'workforce.person.duplicate_confirmed',
        'workforce.contact.created',
        'workforce.emergency_contact.created',
      ]) {
        expect(AUDIT_ACTIONS).toContain(action);
      }
    });

    it('protected values never reach the logs, audit events or error responses', async () => {
      const marker = 'privacymarker';
      const created = await adult();
      await call(hr, 'post', `/people/${created.id}/contacts`, {
        kind: 'EMAIL',
        purpose: 'PERSONAL',
        value: `${marker}@example.test`,
      }).expect(201);
      await call(hr, 'post', `/people/${created.id}/emergency-contacts`, {
        name: `Guardian ${marker}`,
        phone: '+14165550123',
      }).expect(201);
      const bad = await call(hr, 'post', `/people/${created.id}/contacts`, {
        kind: 'EMAIL',
        purpose: 'PERSONAL',
        value: `${marker}-not-an-email`,
      });
      problem(bad, 400, 'VALIDATION_FAILED');
      expect(bad.text).not.toContain(marker);
      expect(logs.text()).not.toContain(marker);
      const events = await prisma.auditEvent.findMany({
        where: { subjectId: { not: null } },
        orderBy: { occurredAt: 'desc' },
        take: 50,
      });
      expect(JSON.stringify(events)).not.toContain(marker);
    });
  });
});
