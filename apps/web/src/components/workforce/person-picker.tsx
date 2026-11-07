'use client';

import { personListResponseSchema } from '@iok/contracts';
import { Search, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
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
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const handle = setTimeout(() => setQuery(text.trim()), 250);
    return () => clearTimeout(handle);
  }, [text]);
  const results = useApiQuery(
    value === null && query.length >= 2
      ? `/people${queryString({ q: query, pageSize: 8, status: 'ACTIVE' })}`
      : null,
    personListResponseSchema,
  );

  if (value) {
    return (
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-ink">{label}</p>
        <div className="flex min-h-11 items-center justify-between gap-3 rounded-control border border-line bg-canvas px-3 py-2">
          <span className="min-w-0 break-words text-sm text-ink">{value.displayName}</span>
          <Button
            variant="ghost"
            onClick={() => {
              onChange(null);
              setText('');
            }}
          >
            <X aria-hidden className="size-4" />
            Change
          </Button>
        </div>
        {error ? <p className="text-sm text-danger-700">{error}</p> : null}
      </div>
    );
  }

  const items = (results.data?.items ?? []).filter((p) => !exclude.includes(p.id));
  return (
    <div className="space-y-2">
      <Field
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
      <div id={listId} aria-live="polite">
        {query.length < 2 ? null : results.loading ? (
          <Spinner label="Searching" />
        ) : results.error ? (
          <ApiErrorAlert error={results.error} title="People could not be searched" />
        ) : items.length === 0 ? (
          <p className="text-sm text-ink-muted">No one you can see matches “{query}”.</p>
        ) : (
          <ul className="divide-y divide-line rounded-control border border-line">
            {items.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="flex min-h-11 w-full flex-col items-start px-3 py-2 text-left transition-colors hover:bg-canvas focus-visible:bg-canvas focus-visible:outline-2 focus-visible:outline-brand-600"
                  onClick={() => onChange({ id: p.id, displayName: p.displayName })}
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
