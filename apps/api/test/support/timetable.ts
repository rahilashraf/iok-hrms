import { randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  personCreatedResponseSchema,
  type TimetableResponse,
  timetableResponseSchema,
  type TimetableSaveResponse,
  timetableSaveResponseSchema,
} from '@iok/contracts';
import type request from 'supertest';
import type { Actor } from './access.js';
import { scheduleClient } from './schedules.js';
import { nextEmployeeId } from './employee-ids.js';

/** Synthetic Salah timetable fixtures for the Batch 3.1B suites (real API). */
/**
 * Synthetic names from letters g–z only, so they never contain the random a–f strings other
 * suites search for, and are distinct enough not to trip duplicate-person detection.
 */
export function distinctName(length = 10): string {
  const letters = 'ghijklmnopqrstuvwxyz';
  return Array.from({ length }, () => letters[randomInt(letters.length)]).join('');
}

export function timetableClient(app: INestApplication) {
  const s = scheduleClient(app);
  return {
    ...s,
    /** A synthetic adult with a distinctive name (see {@link distinctName}). */
    async imamPerson(
      actor: Actor,
      ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' | 'UNKNOWN' = 'KNOWN_ADULT',
    ): Promise<string> {
      const res = s.ok(
        await s.call(actor, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: `Imam ${distinctName(6)}`,
          legalFamilyName: `Slot ${distinctName(10)}`,
          ageCategory,
        }),
        201,
      );
      return personCreatedResponseSchema.parse(res.body).id;
    },
    put(actor: Actor, body: Record<string, unknown>): Promise<request.Response> {
      return s.call(actor, 'put', '/schedules/series/timetable', {
        reason: 'Synthetic timetable',
        ...body,
      });
    },
    async save(actor: Actor, body: Record<string, unknown>): Promise<TimetableSaveResponse> {
      const res = s.ok(
        await s.call(actor, 'put', '/schedules/series/timetable', {
          reason: 'Synthetic timetable',
          ...body,
        }),
        200,
      );
      return timetableSaveResponseSchema.parse(res.body);
    },
    async read(actor: Actor, query: string): Promise<TimetableResponse> {
      const res = s.ok(await s.call(actor, 'get', `/schedules/series/timetable?${query}`), 200);
      return timetableResponseSchema.parse(res.body);
    },
  };
}
