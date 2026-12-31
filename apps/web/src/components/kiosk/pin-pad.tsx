'use client';

import { Delete } from 'lucide-react';
import { useEffect } from 'react';
import { cx } from '@/lib/cx';

/**
 * Touch keypad (FRONTEND-AND-UX §4.4–§4.5): 64 px+ targets, screen-reader labels on every key.
 * The value lives only in the parent's memory and is never written anywhere. A PIN is shown as
 * dots and its digits are never announced; the employee ID is not secret and is shown.
 *
 * `length` is the most digits accepted. With `minLength` (variable length: an employee ID of 5 to
 * 10 digits, a PIN of 4 to 6) the entry is complete from `minLength` digits; it never advances by
 * itself, the person always presses the submit key.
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
  const complete = value.length >= min && value.length <= length;
  // Fixed length: one box per digit. Variable: the entered digits plus the boxes still required.
  const boxes = variable ? Math.min(length, Math.max(min, value.length)) : length;

  // A hardware keyboard works too (accessibility; some tablets have cases with keys).
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (disabled || event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) {
        if (value.length < length) onChange(value + event.key);
        event.preventDefault();
      } else if (event.key === 'Backspace') {
        onChange(value.slice(0, -1));
        event.preventDefault();
      } else if (event.key === 'Enter' && complete) {
        onSubmit();
        event.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [value, length, complete, disabled, onChange, onSubmit]);

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  const keyClass =
    'flex h-20 items-center justify-center rounded-card border border-line-strong bg-surface text-[32px] font-semibold text-ink shadow-card outline-none select-none active:bg-brand-50 focus-visible:ring-4 focus-visible:ring-focus disabled:opacity-50';

  return (
    <div className="flex w-full max-w-sm flex-col items-center gap-6">
      <div className="text-center">
        <p className="text-[24px] font-semibold text-ink">{label}</p>
        <div
          role="img"
          aria-label={
            masked
              ? variable
                ? `${value.length} ${value.length === 1 ? 'digit' : 'digits'} entered (${min} to ${length} digits)`
                : `${value.length} of ${length} digits entered`
              : variable && value.length > 0
                ? `Entered ${value.split('').join(' ')} (${min} to ${length} digits)`
                : value.length > 0
                  ? `Entered ${value.split('').join(' ')}`
                  : 'Nothing entered'
          }
          className={cx('mt-4 flex justify-center', variable ? 'gap-1.5' : 'gap-3')}
        >
          {Array.from({ length: boxes }, (_, i) => (
            <span
              key={i}
              aria-hidden
              className={cx(
                'flex h-14 items-center justify-center rounded-control border-2 font-semibold',
                variable ? 'w-8 text-[24px]' : 'w-11 text-[28px]',
                i < value.length
                  ? 'border-brand-700 text-ink'
                  : 'border-line-strong text-ink-subtle',
              )}
            >
              {i < value.length ? (masked ? '•' : value[i]) : ''}
            </span>
          ))}
        </div>
        {variable ? (
          <p className="mt-2 text-ink-muted">
            {min} to {length} digits, then {submitLabel}
          </p>
        ) : null}
      </div>
      <div className="grid w-full grid-cols-3 gap-3">
        {keys.map((k) => (
          <button
            key={k}
            type="button"
            aria-label={`digit ${k}`}
            className={keyClass}
            disabled={disabled || value.length >= length}
            onClick={() => onChange(value + k)}
          >
            {k}
          </button>
        ))}
        <button
          type="button"
          aria-label="Delete last digit"
          className={keyClass}
          disabled={disabled || value.length === 0}
          onClick={() => onChange(value.slice(0, -1))}
        >
          <Delete aria-hidden className="size-8" />
        </button>
        <button
          type="button"
          aria-label="digit 0"
          className={keyClass}
          disabled={disabled || value.length >= length}
          onClick={() => onChange(value + '0')}
        >
          0
        </button>
        <button
          type="button"
          aria-label={submitLabel}
          className={cx(
            keyClass,
            'border-brand-700 bg-brand-700 text-[22px] text-white active:bg-brand-800',
          )}
          disabled={disabled || !complete}
          onClick={onSubmit}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}
