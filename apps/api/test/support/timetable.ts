import type { INestApplication } from '@nestjs/common';
import {
  type TimetableResponse,
  timetableResponseSchema,
  type TimetableSaveResponse,
  timetableSaveResponseSchema,
} from '@iok/contracts';
import type request from 'supertest';
import type { Actor } from './access.js';
import { scheduleClient } from './schedules.js';

/** Synthetic Salah timetable fixtures for the Batch 3.1B suites (real API). */
export function timetableClient(app: INestApplication) {
  const s = scheduleClient(app);
  return {
    ...s,
    put(actor: Actor, body: Record<string, unknown>): Promise<request.Response> {
      return s.call(actor, 'put', '/schedules/series/timetable', {
        reason: 'Synthetic timetable',
        ...body,
      }) as Promise<request.Response>;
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
