import { describe, expect, it } from 'vitest';
import { WorkforceImpactService } from './workforce-impact.service.js';

/** Batch 3.8C correction P38C-T1: the transfer copy's dates when the duties are moved. Pure. */
describe('WorkforceImpactService.afterMovedDuties (P38C-T1)', () => {
  const row = (over: Record<string, unknown>) =>
    ({
      id: '00000000-0000-7000-8000-000000000001',
      assignment_id: '00000000-0000-7000-8000-000000000002',
      status: 'ACTIVE',
      start_date: new Date('2026-11-01T00:00:00Z'),
      end_date: null,
      materialized_through: new Date('2027-05-17T00:00:00Z'),
      version: 3,
      action: 'END_AND_COPY',
      cut: '2026-11-16',
      to_program_id: null,
      copy_from: '2026-11-17',
      copy_until: null,
      ...over,
    }) as Parameters<typeof WorkforceImpactService.afterMovedDuties>[0];

  it('starts the copy the day after the last materialized date', () => {
    expect(WorkforceImpactService.afterMovedDuties(row({}))).toMatchObject({
      action: 'END_AND_COPY',
      copy_from: '2027-05-18',
      copy_until: null,
    });
  });

  it('keeps a later copy start (a later start date or new start)', () => {
    expect(
      WorkforceImpactService.afterMovedDuties(row({ copy_from: '2027-06-01' })).copy_from,
    ).toBe('2027-06-01');
  });

  it('is unchanged without materialized dates (a draft) or without a copy', () => {
    const draft = row({ materialized_through: null, action: 'CANCEL_AND_COPY' });
    expect(WorkforceImpactService.afterMovedDuties(draft)).toBe(draft);
    const ended = row({ action: 'END', copy_from: null });
    expect(WorkforceImpactService.afterMovedDuties(ended)).toBe(ended);
  });

  it('makes no copy, and says so, when every remaining date was materialized', () => {
    expect(
      WorkforceImpactService.afterMovedDuties(row({ copy_until: '2027-05-17' })),
    ).toMatchObject({ action: 'END', copy_from: null, copy_until: null });
    expect(
      WorkforceImpactService.afterMovedDuties(
        row({ action: 'CANCEL_AND_COPY', copy_until: '2027-01-01' }),
      ),
    ).toMatchObject({ action: 'CANCEL', copy_from: null });
  });
});
