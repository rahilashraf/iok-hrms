import type { INestApplication } from '@nestjs/common';
import {
  type ShiftOccurrence,
  shiftOccurrenceSchema,
  templateCreatedResponseSchema,
  type TemplateCreatedResponse,
} from '@iok/contracts';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Actor } from './access.js';
import { workClient } from './work.js';

/**
 * Synthetic scheduling fixtures for the Batch 3.1A suites (all through the real API).
 * `w` is the shared workforce client; schedule calls reuse its `call`, `ok` and `problem`.
 */
export function scheduleClient(app: INestApplication) {
  const w = workClient(app);
  const prisma = app.get(PrismaService);

  return {
    ...w,
    prisma,

    async template(
      actor: Actor,
      body: Record<string, unknown>,
      status = 201,
    ): Promise<TemplateCreatedResponse> {
      const res = w.ok(await w.call(actor, 'post', '/schedules/templates', body), status);
      return templateCreatedResponseSchema.parse(res.body);
    },

    async duty(actor: Actor, body: Record<string, unknown>): Promise<ShiftOccurrence> {
      const res = w.ok(
        await w.call(actor, 'post', '/schedules/occurrences', {
          reason: 'Synthetic one-off duty',
          ...body,
        }),
        201,
      );
      return shiftOccurrenceSchema.parse(res.body);
    },

    async version(table: 'template' | 'occurrence', id: string): Promise<number> {
      return table === 'template'
        ? (await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id } })).version
        : (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } })).version;
    },

    /** Rows of the invariant view (must always be empty). */
    async violations(): Promise<{ invariant: string; entity_id: string; detail: string }[]> {
      return prisma.$queryRaw`SELECT invariant, entity_id::text, detail
                              FROM schedule_invariant_violations`;
    },
  };
}

/** An assignment version (for Phase 2 lifecycle calls). */
export async function assignmentVersion(app: INestApplication, id: string): Promise<number> {
  return (await app.get(PrismaService).assignment.findUniqueOrThrow({ where: { id } })).version;
}
