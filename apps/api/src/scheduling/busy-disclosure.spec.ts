import { randomUUID } from 'node:crypto';
import type { Overlap } from '@iok/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service.js';
import { auditEventInputSchema } from '../audit/audit.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import {
  BUSY_DISCLOSED_ACTION,
  BUSY_DISCLOSURE_MAX_PERSON_IDS,
  busyDisclosureEvent,
  BusyTally,
  recordBusyDisclosure,
} from './busy-disclosure.js';
import { OverlapService } from './overlap.service.js';

const auth = { user: { id: randomUUID() } } as unknown as AuthContext;

const full = (personId: string) =>
  ({
    visibility: 'FULL',
    occurrenceId: randomUUID(),
    assignmentId: randomUUID(),
    programId: randomUUID(),
    localDate: '2026-12-01',
    startAt: '2026-12-01T14:00:00.000Z',
    endAt: '2026-12-01T17:00:00.000Z',
    label: `Synthetic ${personId.slice(0, 4)}`,
    workLocationId: null,
  }) as const;

const overlap = (personId: string, a: 'FULL' | 'BUSY', b: 'FULL' | 'BUSY'): Overlap =>
  ({
    personId,
    view: 'WORKING',
    status: 'UNAUTHORIZED',
    overlapStartAt: '2026-12-01T16:00:00.000Z',
    overlapEndAt: '2026-12-01T17:00:00.000Z',
    a: a === 'FULL' ? full(personId) : { visibility: 'BUSY' },
    b: b === 'FULL' ? full(personId) : { visibility: 'BUSY' },
    differentLocations: null,
    authorizationId: null,
  });

describe('BUSY disclosure audit (D-5)', () => {
  it('tallies BUSY sides per Person; FULL-only overlaps tally nothing', () => {
    const p = randomUUID();
    const q = randomUUID();
    expect(OverlapService.busyTally([]).empty).toBe(true);
    expect(OverlapService.busyTally([overlap(p, 'FULL', 'FULL')]).empty).toBe(true);
    const t = OverlapService.busyTally([
      overlap(p, 'FULL', 'BUSY'),
      overlap(p, 'BUSY', 'FULL'),
      overlap(q, 'FULL', 'BUSY'),
      overlap(q, 'FULL', 'FULL'),
    ]);
    expect(t.persons).toEqual([p, q].sort());
    expect(t.intervals).toBe(3);
  });

  it('ignores zero counts', () => {
    const t = new BusyTally();
    t.add(randomUUID(), 0);
    expect(t.empty).toBe(true);
  });

  it('builds one valid event with identifiers and counts only (no times, names or labels)', () => {
    const p = randomUUID();
    const requirementId = randomUUID();
    const t = new BusyTally();
    t.add(p, 2);
    const event = busyDisclosureEvent(auth, 'coverage_candidates', t, { requirementId });
    expect(event).toEqual({
      action: BUSY_DISCLOSED_ACTION,
      outcome: 'SUCCESS',
      actor: { type: 'USER', userId: auth.user.id },
      subject: { type: 'person', id: p },
      details: {
        view: 'coverage_candidates',
        requirementId,
        persons: 1,
        busyIntervals: 2,
        personIds: [p],
        personIdsOmitted: 0,
      },
    });
    expect(auditEventInputSchema.safeParse(event).success).toBe(true);
    expect(JSON.stringify(event)).not.toMatch(/\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}|Synthetic/);
  });

  it('has no subject for several Persons and bounds the listed ids', () => {
    const t = new BusyTally();
    const ids = Array.from({ length: BUSY_DISCLOSURE_MAX_PERSON_IDS + 3 }, () => randomUUID());
    for (const id of ids) t.add(id, 1);
    const event = busyDisclosureEvent(auth, 'overlaps', t, { overlapView: 'WORKING' });
    expect('subject' in event).toBe(false);
    expect(event.details.persons).toBe(ids.length);
    expect(event.details.personIds).toHaveLength(BUSY_DISCLOSURE_MAX_PERSON_IDS);
    expect(event.details.personIdsOmitted).toBe(3);
    expect(event.details.personIds).toEqual([...ids].sort().slice(0, 25));
  });

  it('writes nothing for an empty tally and propagates a failed write (fail closed)', async () => {
    const record = vi.fn().mockRejectedValue(new Error('audit unavailable'));
    const audit = { record } as unknown as AuditService;
    await recordBusyDisclosure(audit, auth, 'overlaps', new BusyTally());
    expect(record).not.toHaveBeenCalled();
    const t = new BusyTally();
    t.add(randomUUID(), 1);
    await expect(recordBusyDisclosure(audit, auth, 'overlaps', t)).rejects.toThrow(
      'audit unavailable',
    );
    expect(record).toHaveBeenCalledTimes(1);
  });
});
