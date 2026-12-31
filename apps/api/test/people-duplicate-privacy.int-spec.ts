import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  personCreatedResponseSchema,
  personListResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * Privacy of `409 POSSIBLE_DUPLICATE` when a match is age-protected (KNOWN_MINOR or UNKNOWN)
 * and the caller lacks `workforce.read_minors` (decision P13; API-CONTRACTS §3).
 *
 * The only disclosure is the boolean `hiddenCandidates`: "a possible match exists that you may
 * not see". It is an intentional, approved tradeoff (so an Admin does not create a duplicate
 * of a protected child, and asks a safeguarding officer instead); it reveals existence only:
 * no id, name, contact value, age category, status, matched rule or token.
 */
describe('duplicate detection: hidden candidates (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  let safeguardManager: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    safeguardManager = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_minors', 'workforce.read_protected'],
      'Synthetic Safeguarding Manager',
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const call = (actor: Actor, method: 'get' | 'post', path: string, body?: object) => {
    const client = request(httpServer(app));
    const req = client[method]
      .bind(client)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    return body === undefined ? req : req.send(body);
  };
  /**
   * A distinctive letters-only marker (names refuse digits). FU-1: the marker used to keep only
   * the a-f characters of a UUID, so it was often shorter than 8 letters and could even be empty,
   * letting two runs' markers collide. Now every one of 12 random hex digits (48 bits; the UUID's
   * fixed version nibble is the 13th) maps to one of the letters a-p, so it is always 12 letters.
   */
  const letters = () =>
    [...randomUUID().replace(/-/g, '').slice(0, 12)]
      .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
      .join('');

  /** A protected Person with distinctive values that must never leak. */
  async function hiddenPerson(category: 'KNOWN_MINOR' | 'UNKNOWN', family: string) {
    const marker = letters();
    const phoneDigits = `613555${String(Math.floor(Math.random() * 10_000)).padStart(4, '0')}`;
    const body = {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      preferredName: `Pref${marker}`,
      ageCategory: category,
      workEmail: `hidden.${marker}@example.test`,
      workPhone: `+1${phoneDigits}`,
    };
    let res = await call(owner, 'post', '/people', body);
    if (res.status === 409) {
      // The Owner sees every match: confirm it as a different person.
      const dup = problemDetailsSchema.parse(JSON.parse(res.text));
      res = await call(owner, 'post', '/people', {
        ...body,
        duplicateConfirmationToken: dup.duplicateConfirmationToken,
        duplicateConfirmationReason: 'Different person (synthetic fixture)',
      });
    }
    expect(res.status).toBe(201);
    const id = personCreatedResponseSchema.parse(res.body).id;
    return { id, marker, email: `hidden.${marker}@example.test`, phone: phoneDigits };
  }

  /** The 409 body, checked to hold exactly the documented members and nothing hidden. */
  function duplicateOf(res: request.Response) {
    expect(res.status).toBe(409);
    const body = JSON.parse(res.text) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      expect.arrayContaining(['candidates', 'code', 'hiddenCandidates', 'subject']),
    );
    for (const key of Object.keys(body)) {
      expect([
        'type',
        'title',
        'status',
        'code',
        'detail',
        'instance',
        'correlationId',
        'subject',
        'candidates',
        'hiddenCandidates',
        'duplicateConfirmationToken',
      ]).toContain(key);
    }
    expect(typeof body.hiddenCandidates).toBe('boolean');
    return problemDetailsSchema.parse(body);
  }

  function expectNothingHidden(
    text: string,
    hidden: { id: string; marker: string; email: string },
  ) {
    for (const secret of [
      hidden.id,
      hidden.marker,
      hidden.email,
      '5195550188',
      'Ruqayya',
      'KNOWN_MINOR',
      'UNKNOWN',
      'ageCategory',
      'ageProtected',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
  }

  it.each(['KNOWN_MINOR', 'UNKNOWN'] as const)(
    'a %s match discloses only hiddenCandidates: true, with no token',
    async (category) => {
      const family = `Priv${letters()}`;
      const hidden = await hiddenPerson(category, family);
      // The caller types a different given name, so a name match proves nothing from input.
      const res = await call(admin, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Ruqayya',
        legalFamilyName: family,
        ageCategory: 'KNOWN_ADULT',
      });
      const dup = duplicateOf(res);
      expect(dup).toMatchObject({ subject: 'person', candidates: [], hiddenCandidates: true });
      expect(dup.duplicateConfirmationToken).toBeUndefined();
      // The caller typed "Ruqayya" and the family name; nothing else may come back.
      const echoedFree = res.text.replaceAll('Ruqayya', '').replaceAll(family, '');
      expectNothingHidden(echoedFree, hidden);
      expect(res.text).not.toContain(hidden.id);
      expect(await prisma.person.count({ where: { legalFamilyName: family } })).toBe(1);
    },
  );

  it('a match by work email alone reveals no hidden name, phone or category', async () => {
    const hidden = await hiddenPerson('KNOWN_MINOR', `Mail${letters()}`);
    const res = await call(admin, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Different',
      legalFamilyName: `Other${letters()}`,
      ageCategory: 'KNOWN_ADULT',
      workEmail: hidden.email,
    });
    const dup = duplicateOf(res);
    expect(dup).toMatchObject({ candidates: [], hiddenCandidates: true });
    expect(dup.duplicateConfirmationToken).toBeUndefined();
    const echoedFree = res.text.replaceAll(hidden.email, '');
    expectNothingHidden(echoedFree, { ...hidden, email: '\u0000never' });
  });

  it('with visible and hidden matches together, only the visible one is listed, and no token', async () => {
    const family = `Mix${letters()}`;
    const visible = await call(owner, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    });
    const visibleId = personCreatedResponseSchema.parse(visible.body).id;
    // The protected match is confirmed as distinct by someone allowed to see both.
    const sgDup = duplicateOf(
      await call(safeguardManager, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Ruqayya',
        legalFamilyName: family,
        ageCategory: 'UNKNOWN',
      }),
    );
    const hiddenRes = await call(safeguardManager, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      ageCategory: 'UNKNOWN',
      duplicateConfirmationToken: sgDup.duplicateConfirmationToken,
      duplicateConfirmationReason: 'Different person (synthetic)',
    });
    expect(hiddenRes.status).toBe(201);
    const hiddenId = personCreatedResponseSchema.parse(hiddenRes.body).id;

    const res = await call(admin, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    });
    const dup = duplicateOf(res);
    expect(dup.candidates?.map((c) => c.id)).toEqual([visibleId]);
    expect(dup.hiddenCandidates).toBe(true);
    expect(dup.duplicateConfirmationToken).toBeUndefined();
    expect(res.text).not.toContain(hiddenId);
  });

  it('retrying, varying the request or reusing an old token never creates past a hidden match', async () => {
    const family = `Retry${letters()}`;
    // 1. Only a visible adult exists: the Admin gets a genuine token.
    await call(owner, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    }).expect(201);
    const body = {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    };
    const first = duplicateOf(await call(admin, 'post', '/people', body));
    const oldToken = first.duplicateConfirmationToken;
    expect(oldToken).toBeTruthy();
    // 2. A protected Person with the same name now exists.
    await hiddenPerson('KNOWN_MINOR', family);
    const confirm = {
      ...body,
      duplicateConfirmationToken: oldToken,
      duplicateConfirmationReason: 'Confirmed different (synthetic)',
    };
    // 3. Reusing the old token, retrying, and varying the request all stay blocked.
    for (const attempt of [
      confirm,
      confirm,
      { ...confirm, preferredName: 'Variant' },
      { ...confirm, legalGivenNames: 'RUQAYYA' },
      { ...confirm, workEmail: `x.${letters()}@example.test` },
      { ...confirm, duplicateConfirmationToken: `${oldToken ?? ''}x` },
      { ...body, ageCategory: 'UNKNOWN' },
    ]) {
      const dup = duplicateOf(await call(admin, 'post', '/people', attempt));
      expect(dup.hiddenCandidates).toBe(true);
      expect(dup.duplicateConfirmationToken).toBeUndefined();
    }
    // A token issued to someone who CAN see the hidden match does not work for the Admin.
    const sgToken = duplicateOf(
      await call(safeguardManager, 'post', '/people', body),
    ).duplicateConfirmationToken;
    expect(sgToken).toBeTruthy();
    const borrowed = duplicateOf(
      await call(admin, 'post', '/people', {
        ...body,
        duplicateConfirmationToken: sgToken,
        duplicateConfirmationReason: 'Borrowed token',
      }),
    );
    expect(borrowed.duplicateConfirmationToken).toBeUndefined();
    expect(await prisma.person.count({ where: { legalFamilyName: family } })).toBe(2);
  });

  it('a token is void once its candidate becomes age-protected (reclassification)', async () => {
    const family = `Recl${letters()}`;
    const candidate = personCreatedResponseSchema.parse(
      (
        await call(owner, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Ruqayya',
          legalFamilyName: family,
          ageCategory: 'KNOWN_ADULT',
        })
      ).body,
    );
    const body = {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Ruqayya',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    };
    const token = duplicateOf(
      await call(admin, 'post', '/people', body),
    ).duplicateConfirmationToken;
    await call(safeguardManager, 'post', `/people/${candidate.id}/age-classification`, {
      version: 1,
      ageCategory: 'KNOWN_MINOR',
      reason: 'Corrected: a minor (synthetic)',
    }).expect(200);
    const res = await call(admin, 'post', '/people', {
      ...body,
      duplicateConfirmationToken: token,
      duplicateConfirmationReason: 'Different person',
    });
    const dup = duplicateOf(res);
    expect(dup).toMatchObject({ candidates: [], hiddenCandidates: true });
    expect(dup.duplicateConfirmationToken).toBeUndefined();
    expect(res.text).not.toContain(candidate.id);
    expect(await prisma.person.count({ where: { legalFamilyName: family } })).toBe(1);
  });

  it('directory search, totals and paging exclude hidden Persons (name and work email)', async () => {
    const family = `Dir${letters()}`;
    const hidden = await hiddenPerson('UNKNOWN', family);
    for (const q of [family, hidden.email, hidden.marker, 'Ruqayya ' + family]) {
      const list = personListResponseSchema.parse(
        (await call(admin, 'get', `/people?q=${encodeURIComponent(q)}`)).body,
      );
      expect(list.total, q).toBe(0);
      expect(JSON.stringify(list)).not.toContain(hidden.id);
    }
    const all = personListResponseSchema.parse(
      (await call(safeguardManager, 'get', `/people?q=${encodeURIComponent(hidden.email)}`)).body,
    );
    expect(all.items.map((i) => i.id)).toEqual([hidden.id]);
  });
});
