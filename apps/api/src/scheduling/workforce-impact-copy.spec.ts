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

/** Batch 3.8D, P38C-T2 = Option B: which resolution field governs an affected duty. Pure. */
describe('WorkforceImpactService.route (P38C-T2, Option B)', () => {
  type Args = Parameters<typeof WorkforceImpactService.route>;
  const duty = (dates: boolean, slot = false) =>
    ({
      dates,
      slot_id: slot ? '00000000-0000-7000-8000-000000000009' : null,
    }) as unknown as Args[0];
  const token = { impactToken: 'x' };
  const both = {
    ...token,
    transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
    uncovered: { action: 'CANCEL' },
  } as Args[2];
  const uncoveredOnly = { ...token, uncovered: { action: 'CANCEL' } } as Args[2];

  it('with transfer: transfer-only duties move (slot duties use slotDuties), whatever else is sent', () => {
    expect(WorkforceImpactService.route(duty(false), 'H1', both)).toBe('transfer');
    expect(WorkforceImpactService.route(duty(false), 'H2', both)).toBe('transfer');
    expect(WorkforceImpactService.route(duty(false), 'H3', both)).toBe('transfer');
    expect(WorkforceImpactService.route(duty(false, true), 'H1', both)).toBe('slotDuties');
  });

  it('duties outside the new dates always use their coverage-specific field', () => {
    expect(WorkforceImpactService.route(duty(true), 'H1', both)).toBe('uncovered');
    expect(WorkforceImpactService.route(duty(true), 'H2', both)).toBe('partlyCovered');
    expect(WorkforceImpactService.route(duty(true), 'H3', both)).toBe('fullyCovered');
    expect(WorkforceImpactService.route(duty(true, true), 'H1', both)).toBe('uncovered');
  });

  it('without transfer, transfer-only duties use their coverage-specific field', () => {
    expect(WorkforceImpactService.route(duty(false), 'H1', uncoveredOnly)).toBe('uncovered');
    expect(WorkforceImpactService.route(duty(false), 'H2', uncoveredOnly)).toBe('partlyCovered');
    expect(WorkforceImpactService.route(duty(false, true), 'H1', uncoveredOnly)).toBe('uncovered');
  });
});
