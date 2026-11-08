import { describe, expect, it } from 'vitest';
import {
  accountLinkSuggestionSchema,
  accountLinkSuggestionsResponseSchema,
  linkAccountRequestSchema,
  linkAccountResponseSchema,
  unlinkAccountRequestSchema,
  unlinkAccountResponseSchema,
} from './account-link.js';
import { AUDIT_ACTIONS } from './audit.js';
import { userDetailSchema } from './users.js';

const uuid = '00000000-0000-4000-8000-000000000001';

describe('account-link contracts', () => {
  it('link requires the user, both versions and a reason; nothing else', () => {
    const ok = { userId: uuid, personVersion: 1, userVersion: 3, reason: 'Verified in person' };
    expect(linkAccountRequestSchema.safeParse(ok).success).toBe(true);
    for (const missing of ['userId', 'personVersion', 'userVersion', 'reason']) {
      const body: Record<string, unknown> = { ...ok };
      delete body[missing];
      expect(linkAccountRequestSchema.safeParse(body).success).toBe(false);
    }
    expect(linkAccountRequestSchema.safeParse({ ...ok, reason: '   ' }).success).toBe(false);
    expect(linkAccountRequestSchema.safeParse({ ...ok, userId: 'not-a-uuid' }).success).toBe(false);
    expect(linkAccountRequestSchema.safeParse({ ...ok, personVersion: 0 }).success).toBe(false);
    expect(linkAccountRequestSchema.safeParse({ ...ok, email: 'x@example.test' }).success).toBe(
      false,
    );
  });

  it('unlink never takes a target account (the current link decides it)', () => {
    const ok = { personVersion: 2, userVersion: 4, reason: 'Linked in error' };
    expect(unlinkAccountRequestSchema.safeParse(ok).success).toBe(true);
    expect(unlinkAccountRequestSchema.safeParse({ ...ok, userId: uuid }).success).toBe(false);
    expect(unlinkAccountRequestSchema.safeParse({ ...ok, reason: '' }).success).toBe(false);
  });

  it('suggestions carry only the approved fields and match sources', () => {
    const item = {
      userId: uuid,
      displayName: 'Synthetic User',
      email: 'synthetic@example.test',
      status: 'ACTIVE',
      matchedOn: 'work_email',
    };
    expect(accountLinkSuggestionSchema.safeParse(item).success).toBe(true);
    expect(accountLinkSuggestionSchema.safeParse({ ...item, matchedOn: 'name' }).success).toBe(
      false,
    );
    expect(
      accountLinkSuggestionSchema.safeParse({ ...item, credentialState: 'PASSWORD_SET' }).success,
    ).toBe(false);
    expect(accountLinkSuggestionSchema.safeParse({ ...item, mfaEnrolled: true }).success).toBe(
      false,
    );
    expect(accountLinkSuggestionsResponseSchema.safeParse({ items: [item] }).success).toBe(true);
  });

  it('responses are explicit projections with versions', () => {
    const person = { id: uuid, displayName: 'Amina T.', status: 'ACTIVE', version: 2 };
    const user = {
      id: uuid,
      email: 'a@example.test',
      displayName: 'Amina',
      status: 'ACTIVE',
      personId: uuid,
      version: 5,
    };
    const security = { signedOut: 1, credentialResetRequired: true };
    expect(linkAccountResponseSchema.safeParse({ person, user, security }).success).toBe(true);
    // B13-8: the link response always says what the link ended.
    expect(linkAccountResponseSchema.safeParse({ person, user }).success).toBe(false);
    expect(
      unlinkAccountResponseSchema.safeParse({
        person,
        user: { ...user, personId: null },
        revokedGrantCount: 0,
      }).success,
    ).toBe(true);
    expect(
      linkAccountResponseSchema.safeParse({
        person: { ...person, dateOfBirth: null },
        user,
        security,
      }).success,
    ).toBe(false);
  });

  it('user detail exposes only a person id and display name, or null', () => {
    const shape = userDetailSchema.shape.person;
    expect(shape.safeParse(null).success).toBe(true);
    expect(shape.safeParse({ id: uuid, displayName: 'Amina' }).success).toBe(true);
    expect(
      shape.safeParse({ id: uuid, displayName: 'Amina', ageCategory: 'KNOWN_MINOR' }).success,
    ).toBe(false);
  });

  it('registers the link audit actions', () => {
    expect(AUDIT_ACTIONS).toEqual(
      expect.arrayContaining(['workforce.account.linked', 'workforce.account.unlinked']),
    );
  });
});
