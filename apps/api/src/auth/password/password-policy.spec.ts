import { describe, expect, it } from 'vitest';
import { PasswordPolicy } from './password-policy.js';

const policy = new PasswordPolicy();
const context = { email: 'fatima.rahman@example.org', displayName: 'Fatima Rahman' };

describe('PasswordPolicy', () => {
  it.each([
    'correct horse battery staple',
    'Maple-Syrup-Kettle-42',
    'tide pools at dawn, 6:15',
    'Qz7#mW2!pL9@vR4x',
    'طاولة-شمس-نهر-٢٠٢٦', // non-Latin passphrases are allowed
  ])('accepts a strong password: %s', (password) => {
    expect(policy.check(password, context)).toEqual([]);
  });

  it('enforces 12 to 128 characters, counted in code points', () => {
    expect(policy.check('Short-Pw-1', context)).toEqual(['must be at least 12 characters']);
    expect(policy.check('x'.repeat(129), context)).toEqual(['must be at most 128 characters']);
    // 12 emoji are 24 UTF-16 code units but 12 characters.
    expect(policy.check('🌙🌳🐪🕌📚🎓🌙🌳🐪🕌📚🎓', context)).not.toContain(
      'must be at least 12 characters',
    );
  });

  it('rejects blank passwords', () => {
    expect(policy.check(' '.repeat(14), context)).toEqual(['must not be blank']);
  });

  it.each([
    '123qweasdzxc', // in the list itself
    'qwerty123456',
    'Password123456', // common word decorated with digits
    '!!Welcome2026!!',
    'Sunshine-2026-!',
    'ILOVEYOU123456',
  ])('rejects a common or decorated-common password: %s', (password) => {
    expect(policy.check(password, context)).toContain(
      'is too common or appears in known password lists',
    );
  });

  it.each(['aaaaaaaaaaaaaa', 'abababababababab', 'abcabcabcabcabc', '1212121212121212'])(
    'rejects repetitive passwords: %s',
    (password) => {
      expect(policy.check(password, context)).toContain('is too repetitive');
    },
  );

  it.each([
    'fatima.rahman-2026-xyz', // email local part
    'MyNameIsFatima-and-I-like-tea', // first name
    'Rahman family garden 77', // last name
    'example.org rocks 2026', // email domain label
    'InstituteOfKnowledge-2026', // organisation name
  ])('rejects passwords containing identity or organisation words: %s', (password) => {
    expect(policy.check(password, context)).toContain(
      'must not contain your email address, name or the organisation name',
    );
  });

  it('ignores identity tokens shorter than four characters', () => {
    expect(
      policy.check('Jo-loves-walnut-bread-9', { email: 'jo@ab.ca', displayName: 'Jo Li' }),
    ).toEqual([]);
  });

  it('requires a new password to differ from the current one', () => {
    const current = 'Maple-Syrup-Kettle-42';
    expect(policy.check(current, { ...context, currentPassword: current })).toEqual([
      'must be different from the current password',
    ]);
  });

  it('never echoes the password in its messages', () => {
    const password = 'fatima-Password123456';
    const messages = policy.check(password, context).join(' ');
    expect(messages).not.toContain(password);
    expect(messages).not.toContain('fatima');
  });
});
