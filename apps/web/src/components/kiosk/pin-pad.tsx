'use client';

import { Delete } from 'lucide-react';
import { useEffect } from 'react';
import {
  appendDigit,
  deleteLastDigit,
  entryAccessibleName,
  isEntryComplete,
} from '@/lib/kiosk/pin-pad-entry';
import { cx } from '@/lib/cx';
import {
  PAD_CLEAR_KEY_CLASS,
  PAD_ID_FIELD_CLASS,
  PAD_KEY_CLASS,
  PAD_SUBMIT_KEY_CLASS,
} from './pin-pad-styles';

/**
 * Touch keypad (FRONTEND-AND-UX §4.4–§4.5): 64 px+ targets, screen-reader labels on every key.
 * The value lives only in the parent's memory and is never written anywhere. A PIN is shown as
 * dots and its digits are never announced; the employee ID is not secret and is shown, in one
 * fixed-size field (like a text input, but not an <input>, so the tablet keyboard never opens).
 *
 * `length` is the most digits accepted. With `minLength` (variable length: an employee ID of 5 to
 * 10 digits, a PIN of 4 to 6) the entry is complete from `minLength` digits; it never advances by
 * itself, the person always presses the submit key (Next or Confirm), which is a full-width
 * button below the keypad with its label visible in every state.
 */
export function PinPad({
  label,
  value,
  length,
  minLength,
  masked,
  onChange,
  onSubmit,
  submitLabel,
  disabled = false,
}: {
  label: string;
  value: string;
  length: number;
  minLength?: number;
  masked: boolean;
  onChange: (next: string) => void;
  onSubmit: () => void;
  submitLabel: string;
  disabled?: boolean;
}) {
  const min = minLength ?? length;
  const variable = min < length;
  const complete = isEntryComplete(value, min, length);
  // PIN (masked), fixed length: one box per digit. Variable: the entered digits plus the boxes
  // still required.
  const boxes = variable ? Math.min(length, Math.max(min, value.length)) : length;
  const full = value.length >= length;

  // A hardware keyboard works too (accessibility; some tablets have cases with keys).
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (disabled || event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) {
        if (!full) onChange(appendDigit(value, event.key, length));
        event.preventDefault();
      } else if (event.key === 'Backspace') {
        onChange(deleteLastDigit(value));
        event.preventDefault();
      } else if (event.key === 'Enter' && complete) {
        onSubmit();
        event.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [value, length, full, complete, disabled, onChange, onSubmit]);

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  const accessibleName = entryAccessibleName(value, { masked, min, max: length });

  return (
    <div className="flex w-full max-w-sm flex-col items-center gap-6">
      <div className="w-full text-center">
        <p className="text-[24px] font-semibold text-ink">{label}</p>
        {masked ? (
          <>
            <div
              role="img"
              aria-label={accessibleName}
              className={cx('mt-4 flex justify-center', variable ? 'gap-1.5' : 'gap-3')}
            >
              {Array.from({ length: boxes }, (_, i) => (
                <span
                  key={i}
                  aria-hidden
                  className={cx(
                    'flex h-14 items-center justify-center rounded-control border-2 font-semibold text-ink',
                    variable ? 'w-8 text-[24px]' : 'w-11 text-[28px]',
                    i < value.length ? 'border-brand-700' : 'border-line-strong',
                  )}
                >
                  {i < value.length ? '•' : ''}
                </span>
              ))}
            </div>
            {variable ? (
              <p className="mt-2 text-ink-muted">
                {min} to {length} digits, then {submitLabel}
              </p>
            ) : null}
          </>
        ) : (
          <div
            role="img"
            aria-label={accessibleName}
            data-testid="pad-entry-field"
            className={cx('mt-4', PAD_ID_FIELD_CLASS)}
          >
            <span aria-hidden>{value}</span>
          </div>
        )}
      </div>
      <div className="grid w-full grid-cols-3 gap-3">
        {keys.map((k) => (
          <button
            key={k}
            type="button"
            aria-label={`digit ${k}`}
            className={PAD_KEY_CLASS}
            disabled={disabled || full}
            onClick={() => onChange(appendDigit(value, k, length))}
          >
            {k}
          </button>
        ))}
        <button
          type="button"
          className={PAD_CLEAR_KEY_CLASS}
          disabled={disabled || value.length === 0}
          onClick={() => onChange('')}
        >
          Clear
        </button>
        <button
          type="button"
          aria-label="digit 0"
          className={PAD_KEY_CLASS}
          disabled={disabled || full}
          onClick={() => onChange(appendDigit(value, '0', length))}
        >
          0
        </button>
        <button
          type="button"
          aria-label="Delete last digit"
          className={PAD_KEY_CLASS}
          disabled={disabled || value.length === 0}
          onClick={() => onChange(deleteLastDigit(value))}
        >
          <Delete aria-hidden className="size-8" />
        </button>
      </div>
      <button
        type="button"
        className={PAD_SUBMIT_KEY_CLASS}
        disabled={disabled || !complete}
        onClick={onSubmit}
      >
        {submitLabel}
      </button>
    </div>
  );
}
