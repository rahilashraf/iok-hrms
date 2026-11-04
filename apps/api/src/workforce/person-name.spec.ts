import { describe, expect, it } from 'vitest';
import { personNameKey } from './person-name.js';

describe('deterministic name key (P13)', () => {
  it('ignores case, accents, punctuation and spacing', () => {
    expect(personNameKey('  Amína  Zahra ', "O'Neil-Test")).toBe(
      personNameKey('amina zahra', 'o neil test'),
    );
  });

  it('keeps given and family names apart and ignores no letters', () => {
    expect(personNameKey('Ali', 'Hassan')).not.toBe(personNameKey('Hassan', 'Ali'));
    expect(personNameKey('Ali', null)).toBe('ali|');
    expect(personNameKey('Ali Hassan', null)).not.toBe(personNameKey('Ali', 'Hassan'));
  });

  it('is exact, not fuzzy: a one-letter difference is a different key', () => {
    expect(personNameKey('Mohammed', 'Test')).not.toBe(personNameKey('Muhammad', 'Test'));
  });

  it('keeps non-Latin scripts', () => {
    expect(personNameKey('فاطمة', null)).toBe('فاطمة|');
  });
});
