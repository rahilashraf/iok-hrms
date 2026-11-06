import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  createAssignmentSupervisionRequestSchema,
  createPersonSupervisionRequestSchema,
  createProgramOversightRequestSchema,
  endRelationshipRequestSchema,
  EXCLUDED_FIELD_NAMES,
  OVERSIGHT_ROLES,
  programOversightSchema,
  REVISION_ENTITY_TYPES,
  SUPERVISION_KINDS,
  SUPERVISION_ROUTES,
  supervisionCreateResponseSchema,
  supervisionRelationshipSchema,
  TIER_2_FIELD_NAMES,
} from './index.js';

const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';

describe('supervision contracts (Batch 2.7; P21, P33, P41, P45)', () => {
  it('has exactly the approved kinds and oversight designations', () => {
    expect(SUPERVISION_KINDS).toEqual(['PRIMARY', 'SECONDARY']);
    expect(OVERSIGHT_ROLES).toEqual(['COORDINATOR', 'SUPERVISOR']);
  });

  it('routes match API-CONTRACTS §6', () => {
    expect(SUPERVISION_ROUTES.assignmentSupervision(id)).toBe(`/assignments/${id}/supervision`);
    expect(SUPERVISION_ROUTES.personSupervision(id)).toBe(`/people/${id}/supervision`);
    expect(SUPERVISION_ROUTES.endSupervision(id)).toBe(`/supervision/${id}/end`);
    expect(SUPERVISION_ROUTES.cancelSupervision(id)).toBe(`/supervision/${id}/cancel`);
    expect(SUPERVISION_ROUTES.programOversight(id)).toBe(`/organization/programs/${id}/oversight`);
    expect(SUPERVISION_ROUTES.endOversight(id)).toBe(`/oversight/${id}/end`);
    expect(SUPERVISION_ROUTES.cancelOversight(id)).toBe(`/oversight/${id}/cancel`);
  });

  it('assignment supervision: reason optional, kind required, dates in order, strict', () => {
    const base = { supervisorPersonId: id, kind: 'PRIMARY', startDate: '2026-09-01' };
    expect(createAssignmentSupervisionRequestSchema.safeParse(base).success).toBe(true);
    expect(
      createAssignmentSupervisionRequestSchema.safeParse({ ...base, endDate: '2026-08-31' })
        .success,
    ).toBe(false);
    expect(
      createAssignmentSupervisionRequestSchema.safeParse({ ...base, kind: undefined }).success,
    ).toBe(false);
    expect(
      createAssignmentSupervisionRequestSchema.safeParse({ ...base, kind: 'LEAD' }).success,
    ).toBe(false);
    // No route to name a role or permission: a relationship is never a grant.
    for (const extra of [
      'roleId',
      'scopeType',
      'permissions',
      'assignmentId',
      'superviseePersonId',
    ])
      expect(
        createAssignmentSupervisionRequestSchema.safeParse({ ...base, [extra]: other }).success,
      ).toBe(false);
  });

  it('person supervision and oversight need a reason', () => {
    const sup = { supervisorPersonId: id, kind: 'SECONDARY', startDate: '2026-09-01' };
    expect(createPersonSupervisionRequestSchema.safeParse(sup).success).toBe(false);
    expect(
      createPersonSupervisionRequestSchema.safeParse({ ...sup, reason: 'Mentor' }).success,
    ).toBe(true);
    const ov = { personId: id, role: 'COORDINATOR', startDate: '2026-09-01' };
    expect(createProgramOversightRequestSchema.safeParse(ov).success).toBe(false);
    expect(createProgramOversightRequestSchema.safeParse({ ...ov, reason: 'Term' }).success).toBe(
      true,
    );
    expect(
      createProgramOversightRequestSchema.safeParse({ ...ov, reason: 'x', role: 'MANAGER' })
        .success,
    ).toBe(false);
    expect(
      createProgramOversightRequestSchema.safeParse({ ...ov, reason: 'x', roleId: other }).success,
    ).toBe(false);
  });

  it('end requests need a version, a last day and a reason', () => {
    expect(
      endRelationshipRequestSchema.safeParse({ version: 1, endDate: '2026-12-31', reason: 'r' })
        .success,
    ).toBe(true);
    expect(endRelationshipRequestSchema.safeParse({ version: 1, reason: 'r' }).success).toBe(false);
    expect(
      endRelationshipRequestSchema.safeParse({ version: 1, endDate: '2026-12-31', reason: ' ' })
        .success,
    ).toBe(false);
  });

  it('responses carry no tier-2, excluded or access fields', () => {
    const fields = [
      ...Object.keys(supervisionRelationshipSchema.shape),
      ...Object.keys(programOversightSchema.shape),
      ...Object.keys(supervisionCreateResponseSchema.shape),
    ];
    for (const f of [...TIER_2_FIELD_NAMES, ...EXCLUDED_FIELD_NAMES])
      expect(fields).not.toContain(f);
    for (const f of ['grants', 'roles', 'permissions', 'scope', 'reason'])
      expect(fields).not.toContain(f);
    expect(
      supervisionCreateResponseSchema.shape.warnings.safeParse(['cross_program_mutual_supervision'])
        .success,
    ).toBe(true);
    expect(supervisionCreateResponseSchema.shape.warnings.safeParse(['granted']).success).toBe(
      false,
    );
  });

  it('history and audit know the new records', () => {
    expect(REVISION_ENTITY_TYPES).toContain('supervision_relationship');
    expect(REVISION_ENTITY_TYPES).toContain('program_oversight');
    for (const a of ['created', 'ended', 'cancelled']) {
      expect(AUDIT_ACTIONS).toContain(`workforce.supervision.${a}`);
      expect(AUDIT_ACTIONS).toContain(`workforce.oversight.${a}`);
    }
  });
});
