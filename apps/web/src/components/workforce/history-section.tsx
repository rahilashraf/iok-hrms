'use client';

import { type PersonRevision, personHistoryResponseSchema } from '@iok/contracts';
import { History } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { apiRequest } from '@/lib/api-client';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import {
  ASSIGNMENT_KIND,
  CHANGE_KIND,
  EMPLOYMENT_CATEGORY,
  END_REASON_CATEGORY,
  ENGAGEMENT_KIND,
  PERSON_STATUS,
  REVISION_ENTITY,
} from '@/lib/labels';
import { ErrorWithReload, useAction } from './ui';

const PAGE = 20;
const PROTECTED_ENTITIES = new Set(['person_protected_details', 'person_emergency_contact']);

/** Tier-1 snapshot fields worth showing, with readable labels and values. */
const FIELD_LABELS: Record<string, string> = {
  legalGivenNames: 'Legal given name(s)',
  legalFamilyName: 'Legal family name',
  preferredName: 'Preferred name',
  status: 'Status',
  kind: 'Kind',
  employmentCategory: 'Category',
  startDate: 'Start',
  endDate: 'End',
  endReasonCategory: 'End reason',
  value: 'Value',
  purpose: 'Purpose',
  isPrimary: 'Primary',
  employeeId: 'Employee ID',
  previousEmployeeId: 'Previous employee ID (retired)',
};

function displayValue(
  key: string,
  value: string | number | boolean | null,
  entityType: string,
): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const text = String(value);
  if (key === 'startDate' || key === 'endDate') return formatCalendarDate(text);
  if (key === 'status')
    return PERSON_STATUS[text]?.label ?? text.charAt(0) + text.slice(1).toLowerCase();
  if (key === 'kind') {
    return entityType === 'engagement'
      ? (ENGAGEMENT_KIND[text]?.label ?? text)
      : entityType === 'assignment'
        ? (ASSIGNMENT_KIND[text]?.label ?? text)
        : text;
  }
  if (key === 'employmentCategory') return EMPLOYMENT_CATEGORY[text] ?? text;
  if (key === 'endReasonCategory') return END_REASON_CATEGORY[text] ?? text;
  return text;
}

/**
 * Record history from `GET /people/:id/history` (keyset pages, newest first), loaded only when
 * asked. The API filters revisions by tier and age protection; tier-2 snapshots are never
 * rendered here (a protected change is shown only as having happened).
 */
/** Keyed by the record version by its parent, so a change collapses the shown history. */
export function HistorySection({ personId }: { personId: string }) {
  const [items, setItems] = useState<PersonRevision[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const { busy, error, run } = useAction();

  async function load(cursor: string | null) {
    const query = new URLSearchParams({ limit: String(PAGE) });
    if (cursor) query.set('cursor', cursor);
    const res = await run(() =>
      apiRequest(`/people/${personId}/history?${query.toString()}`, {
        schema: personHistoryResponseSchema,
      }),
    );
    if (!res) return;
    setItems((current) => [...(cursor ? (current ?? []) : []), ...res.data.items]);
    setNext(res.data.nextCursor);
  }

  return (
    <Card aria-labelledby="history-heading">
      <CardHeader
        title={<span id="history-heading">History</span>}
        description="Every change to this person's records, newest first."
        action={
          items === null ? (
            <Button
              variant="secondary"
              loading={busy}
              icon={<History aria-hidden className="size-4" />}
              onClick={() => void load(null)}
            >
              Show history
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => setItems(null)}>
              Hide history
            </Button>
          )
        }
      />
      <CardBody className="space-y-4">
        {error ? <ErrorWithReload error={error} /> : null}
        {items === null ? (
          <p className="text-sm text-ink-muted">Hidden. Show it to review past changes.</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-ink-muted">No history to show.</p>
        ) : (
          <ol className="relative space-y-4 border-l border-line pl-5" aria-label="Changes">
            {items.map((r) => (
              <li key={r.id} className="relative">
                <span
                  aria-hidden
                  className="absolute top-1.5 -left-[25px] size-2.5 rounded-full border-2 border-surface bg-brand-600"
                />
                <p className="text-sm font-medium text-ink">
                  {REVISION_ENTITY[r.entityType] ?? r.entityType}:{' '}
                  {CHANGE_KIND[r.changeKind] ?? r.changeKind.replaceAll('_', ' ')}
                </p>
                <p className="text-xs text-ink-muted">
                  <time dateTime={r.recordedAt}>{formatDateTime(r.recordedAt)}</time>
                  {r.actor ? ` · by ${r.actor.displayName}` : ''}
                </p>
                {r.reason ? <p className="mt-1 text-sm text-ink">Reason: {r.reason}</p> : null}
                {PROTECTED_ENTITIES.has(r.entityType) ||
                (r.entityType === 'person_contact_point' && r.snapshot.purpose === 'PERSONAL') ? (
                  <p className="mt-1 text-sm text-ink-muted">
                    Protected details are not shown in the history.
                  </p>
                ) : (
                  <dl className="mt-1 grid gap-x-4 gap-y-0.5 text-sm sm:grid-cols-[auto_1fr]">
                    {Object.entries(r.snapshot)
                      .filter(([key]) => key in FIELD_LABELS)
                      .map(([key, value]) => (
                        <div key={key} className="contents">
                          <dt className="text-ink-muted">{FIELD_LABELS[key]}</dt>
                          <dd className="text-ink break-words">
                            {displayValue(key, value, r.entityType)}
                          </dd>
                        </div>
                      ))}
                  </dl>
                )}
              </li>
            ))}
          </ol>
        )}
        {items !== null && next ? (
          <Button variant="secondary" loading={busy} onClick={() => void load(next)}>
            Show older changes
          </Button>
        ) : null}
      </CardBody>
    </Card>
  );
}
