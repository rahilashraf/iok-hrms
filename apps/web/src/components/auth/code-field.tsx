'use client';

import { Field } from '@/components/ui/field';

/** Six-digit authenticator code: numeric keypad, one-time-code autofill, no spellcheck. */
export function CodeField({
  value,
  onChange,
  error,
  label = 'Authentication code',
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  label?: string;
}) {
  return (
    <Field
      label={label}
      hint="Enter the 6-digit code shown in your authenticator app."
      name="code"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]{6}"
      maxLength={6}
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
      error={error}
      className="[&_input]:font-mono [&_input]:text-lg [&_input]:tracking-[0.4em]"
      required
    />
  );
}
