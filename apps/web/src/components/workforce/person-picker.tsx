'use client';

import { personListResponseSchema } from '@iok/contracts';
import { Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';

export interface PickedPerson {
  readonly id: string;
  readonly displayName: string;
}

/**
 * Choose a Person by name (Batch 2.9). Results come from `GET /people`, which the API filters
 * in SQL to the Persons the caller may see (scope and age protection), so the picker can only
 * ever offer people the caller is allowed to name. Nothing is cached beyond the open dialog.
 *
 * Accessibility: the chosen value is a labelled group with its error attached; focus moves to
 * "Change" after choosing and back to the search after "Change"; only the number of matches is
 * announced.
 */
export function PersonPicker({
  label,
  value,
  onChange,
  exclude = [],
  error,
  hint,
}: {
  label: string;
  value: PickedPerson | null;
  onChange: (person: PickedPerson | null) => void;
  /** Persons that cannot be chosen (e.g. the supervisee). */
  exclude?: readonly string[];
  error?: string | null;
  hint?: string;
}) {
  const listId = useId();
  const labelId = useId();
  const errorId = useId();
  const statusId = useId();
  const changeRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const focusNext = useRef<'change' | 'input' | null>(null);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const handle = setTimeout(() => setQuery(text.trim()), 250);
    return () => clearTimeout(handle);
  }, [text]);
  useEffect(() => {
    if (focusNext.current === 'change') changeRef.current?.focus();
    if (focusNext.current === 'input') inputRef.current?.focus();
    focusNext.current = null;
  }, [value]);
  const results = useApiQuery(
    value === null && query.length >= 2
      ? `/people${queryString({ q: query, pageSize: 8, status: 'ACTIVE' })}`
      : null,
    personListResponseSchema,
  );

  if (value) {
    return (
      <div
        role="group"
        aria-labelledby={labelId}
        aria-describedby={error ? errorId : undefined}
        className="space-y-1.5"
      >
        <p id={labelId} className="text-sm font-medium text-ink">
          {label}
        </p>
        <div className="flex min-h-11 items-center justify-between gap-3 rounded-control border border-line bg-canvas px-3 py-2">
          <span className="min-w-0 break-words text-sm text-ink">{value.displayName}</span>
          <Button
            ref={changeRef}
            variant="ghost"
            aria-label={`Change ${label.replace(/ \(required\)$/, '').toLowerCase()}: ${value.displayName}`}
            onClick={() => {
              focusNext.current = 'input';
              onChange(null);
              setText('');
            }}
          >
            <X aria-hidden className="size-4" />
            Change
          </Button>
        </div>
        {error ? (
          <p id={errorId} className="text-sm text-danger-700">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const items = (results.data?.items ?? []).filter((p) => !exclude.includes(p.id));
  const status =
    query.length < 2
      ? ''
      : results.loading
        ? 'Searching'
        : results.error
          ? 'Search failed'
          : `${items.length} ${items.length === 1 ? 'match' : 'matches'}`;
  return (
    <div className="space-y-2">
      <Field
        ref={inputRef}
        label={label}
        type="search"
        value={text}
        autoComplete="off"
        placeholder="Type at least 2 letters of a name"
        onChange={(e) => setText(e.target.value)}
        hint={hint}
        error={error ?? undefined}
        aria-controls={listId}
        trailing={<Search aria-hidden className="size-4 text-ink-subtle" />}
      />
      <p id={statusId} role="status" className="sr-only">
        {status}
      </p>
      <div id={listId}>
        {query.length < 2 ? null : results.loading ? (
          <Spinner label="Searching" />
        ) : results.error ? (
          <ApiErrorAlert error={results.error} title="People could not be searched" />
        ) : items.length === 0 ? (
          <p className="text-sm text-ink-muted">No one you can see matches “{query}”.</p>
        ) : (
          <ul
            aria-label={`Matching people for ${label.replace(/ \(required\)$/, '').toLowerCase()}`}
            className="divide-y divide-line rounded-control border border-line"
          >
            {items.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="flex min-h-11 w-full flex-col items-start px-3 py-2 text-left transition-colors hover:bg-canvas focus-visible:bg-canvas focus-visible:outline-2 focus-visible:outline-brand-600"
                  onClick={() => {
                    focusNext.current = 'change';
                    onChange({ id: p.id, displayName: p.displayName });
                  }}
                >
                  <span className="text-sm font-medium text-ink">{p.displayName}</span>
                  {p.assignments.length > 0 ? (
                    <span className="text-xs text-ink-muted">
                      {p.assignments
                        .slice(0, 2)
                        .map((a) => `${a.program.name} · ${a.position.title}`)
                        .join('; ')}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
