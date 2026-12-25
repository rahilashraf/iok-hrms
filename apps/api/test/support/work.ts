import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type Assignment,
  assignmentSchema,
  type Engagement,
  engagementSchema,
  personCreatedResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { expect } from 'vitest';
import { localDate } from '../../src/common/local-date.js';
import { httpServer } from '../helpers.js';
import type { Actor } from './access.js';
import { nextEmployeeId } from './employee-ids.js';

/** Synthetic workforce fixtures for the Batch 2.4 suites (all through the real API). */
export function workClient(app: INestApplication) {
  type Method = 'get' | 'post' | 'patch' | 'put';
  const call = (actor: Actor, method: Method, path: string, body?: object, key?: string) => {
    const client = request(httpServer(app));
    let req = client[method]
      .bind(client)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    if (key) req = req.set('idempotency-key', key);
    return body === undefined ? req : req.send(body);
  };

  const ok = (res: request.Response, status: number) => {
    expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status });
    return res;
  };

  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status });
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.code).toBe(code);
    return body;
  };

  /**
   * A 12-letter synthetic suffix (16 letters, 16^12 values). The earlier form kept only the a–f
   * characters of a UUID (sometimes 3–5 letters), so two synthetic Persons in the shared test
   * database could share a name and be refused as POSSIBLE_DUPLICATE (Batch 4.3A verification).
   */
  const letters = () =>
    randomUUID()
      .replace(/-/g, '')
      .slice(0, 12)
      .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)] ?? 'g');

  return {
    call,
    ok,
    problem,
    letters,

    async program(owner: Actor, name = `Synthetic Program ${letters()}`): Promise<string> {
      return (
        ok(await call(owner, 'post', '/organization/programs', { name }), 201).body as {
          id: string;
        }
      ).id;
    },
    async position(owner: Actor, title = `Synthetic Position ${letters()}`): Promise<string> {
      return (
        ok(await call(owner, 'post', '/organization/positions', { title }), 201).body as {
          id: string;
        }
      ).id;
    },
    async location(owner: Actor, name = `Synthetic Site ${letters()}`): Promise<string> {
      return (
        ok(await call(owner, 'post', '/organization/work-locations', { name }), 201).body as {
          id: string;
        }
      ).id;
    },
    async person(
      owner: Actor,
      ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' | 'UNKNOWN' = 'KNOWN_ADULT',
    ): Promise<string> {
      const res = ok(
        await call(owner, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Amina',
          legalFamilyName: `Work${letters()}`,
          ageCategory,
        }),
        201,
      );
      return personCreatedResponseSchema.parse(res.body).id;
    },
    async engagement(
      actor: Actor,
      personId: string,
      body: Record<string, unknown>,
    ): Promise<Engagement> {
      const res = ok(await call(actor, 'post', `/people/${personId}/engagements`, body), 201);
      return engagementSchema.parse(res.body);
    },
    async assignment(
      actor: Actor,
      engagementId: string,
      body: Record<string, unknown>,
    ): Promise<Assignment> {
      const res = ok(
        await call(actor, 'post', `/engagements/${engagementId}/assignments`, body),
        201,
      );
      return assignmentSchema.parse(res.body);
    },
  };
}

/** Today's organization date and offsets from it (YYYY-MM-DD, America/Toronto). */
export function torontoToday(): string {
  return localDate(new Date(), 'America/Toronto');
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
