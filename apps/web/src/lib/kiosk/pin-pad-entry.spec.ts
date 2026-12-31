import { describe, expect, it } from 'vitest';
import {
  PAD_CLEAR_KEY_CLASS,
  PAD_ID_FIELD_CLASS,
  PAD_KEY_CLASS,
  PAD_SUBMIT_KEY_CLASS,
} from '@/components/kiosk/pin-pad-styles';
import {
  appendDigit,
  conflictingColourUtilities,
  deleteLastDigit,
  entryAccessibleName,
  isEntryComplete,
} from './pin-pad-entry';

describe('kiosk keypad entry', () => {
  it('keeps digits exactly as typed, leading zeros included, up to the maximum', () => {
    let v = '';
    for (const d of '0012345678') v = appendDigit(v, d, 10);
    expect(v).toBe('0012345678');
    expect(appendDigit(v, '9', 10)).toBe('0012345678');
    expect(appendDigit('00', 'x', 10)).toBe('00');
    expect(appendDigit('00', '12', 10)).toBe('00');
  });

  it('Backspace removes only the last digit; on empty it stays empty', () => {
    expect(deleteLastDigit('00123')).toBe('0012');
    expect(deleteLastDigit('')).toBe('');
  });

  it('is complete from the minimum to the maximum length (ID 5 to 10, PIN 4 to 6)', () => {
    expect(isEntryComplete('', 5, 10)).toBe(false);
    expect(isEntryComplete('0012', 5, 10)).toBe(false);
    expect(isEntryComplete('00123', 5, 10)).toBe(true);
    expect(isEntryComplete('00123456', 5, 10)).toBe(true);
    expect(isEntryComplete('0012345678', 5, 10)).toBe(true);
    expect(isEntryComplete('00123456789', 5, 10)).toBe(false);
    expect(isEntryComplete('012', 4, 6)).toBe(false);
    expect(isEntryComplete('0123', 4, 6)).toBe(true);
  });

  it('announces ID digits one by one (leading zeros audible) and never a PIN digit', () => {
    expect(entryAccessibleName('', { masked: false, min: 5, max: 10 })).toBe('Nothing entered');
    expect(entryAccessibleName('00123', { masked: false, min: 5, max: 10 })).toBe(
      'Entered 0 0 1 2 3',
    );
    const pin = entryAccessibleName('0481', { masked: true, min: 4, max: 6 });
    expect(pin).toBe('4 digits entered (4 to 6 digits)');
    expect(pin).not.toMatch(/0481|0 4 8 1/);
    expect(entryAccessibleName('5', { masked: true, min: 4, max: 6 })).toBe(
      '1 digit entered (4 to 6 digits)',
    );
    expect(entryAccessibleName('12', { masked: true, min: 4, max: 4 })).toBe(
      '2 of 4 digits entered',
    );
  });
});

describe('keypad class strings (invisible submit label regression)', () => {
  it('detects two unprefixed utilities for the same colour property', () => {
    // The class string that rendered the submit label white on white before the hotfix.
    const before =
      'flex h-20 rounded-card border border-line-strong bg-surface text-[32px] font-semibold text-ink active:bg-brand-50 disabled:opacity-50 border-brand-700 bg-brand-700 text-[22px] text-white active:bg-brand-800';
    expect(conflictingColourUtilities(before).sort()).toEqual([
      'background',
      'border colour',
      'text colour',
    ]);
    expect(conflictingColourUtilities('border-2 border-x-4 text-[22px] text-2xl bg-white')).toEqual(
      [],
    );
  });

  it.each([
    ['digit key', PAD_KEY_CLASS],
    ['Clear key', PAD_CLEAR_KEY_CLASS],
    ['Next / Confirm key', PAD_SUBMIT_KEY_CLASS],
    ['employee ID field', PAD_ID_FIELD_CLASS],
  ])('%s sets each colour property once', (_name, classes) => {
    expect(conflictingColourUtilities(classes)).toEqual([]);
  });

  it('the submit key is brand with white text, and its disabled label stays legible', () => {
    const c = PAD_SUBMIT_KEY_CLASS.split(' ');
    expect(c).toEqual(expect.arrayContaining(['bg-brand-700', 'text-white', 'border-brand-700']));
    expect(c).not.toContain('bg-surface');
    expect(c).not.toContain('disabled:opacity-50');
    expect(c).toEqual(
      expect.arrayContaining(['disabled:bg-surface-muted', 'disabled:text-ink-muted']),
    );
  });

  it('the ID field has a fixed size and does not wrap', () => {
    const c = PAD_ID_FIELD_CLASS.split(' ');
    expect(c).toEqual(
      expect.arrayContaining(['h-20', 'w-full', 'whitespace-nowrap', 'overflow-hidden']),
    );
  });
});
