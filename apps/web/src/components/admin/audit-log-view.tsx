'use client';

import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  AUDIT_OUTCOMES,
  type AuditEvent,
  type AuditEventListResponse,
  auditEventListResponseSchema,
} from '@iok/contracts';
import { ChevronRight, Filter, ScrollText, X } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { type ApiError, apiRequest } from '@/lib/api-client';
import { cx } from '@/lib/cx';
import { formatDateTime } from '@/lib/format';
import { AUDIT_ACTION_LABEL, AUDIT_CATEGORY_LABEL, AUDIT_OUTCOME } from '@/lib/labels';
import { toApiError, useApiQuery } from '@/lib/use-api';
import { NoAccess } from './no-access';

const PAGE_SIZE = 25;
const CORRELATION = /^[A-Za-z0-9._:-]{8,128}$/;

export function actionLabel(action: string): string {
  return AUDIT_ACTION_LABEL[action] ?? action;
}

/** System actor labels recorded by the API, in plain language. */
const ACTOR_LABEL: Readonly<Record<string, string>> = {
  'anonymous-client': 'Not signed in',
};

/** Subject types in plain language. */
const SUBJECT_LABEL: Readonly<Record<string, string>> = {
  user: 'Account',
  session: 'Session',
  mfa_challenge: 'Sign-in step',
  role: 'Role',
  invitation: 'Invitation',
};

function actorText(event: AuditEvent): string {
  if (event.actor.type === 'USER') return event.actor.displayName ?? 'Removed account';
  // Phase 4: kiosk devices (no DEVICE event can exist before Batch 4.2).
  if (event.actor.type === 'DEVICE') return 'Kiosk device';
  const label = event.actor.label;
  if (label) return ACTOR_LABEL[label] ?? label;
  return event.actor.type === 'CLI' ? 'Operator command' : 'IOK HRMS';
}

function subjectKind(type: string): string {
  return SUBJECT_LABEL[type] ?? type;
}

/**
 * The subject's name when it is an account; otherwise its kind and the *end* of its ID
 * (IDs are time-ordered, so their beginnings look alike).
 */
function subjectText(event: AuditEvent): string | null {
  if (!event.subject) return null;
  if (event.subject.displayName) return event.subject.displayName;
  const kind = subjectKind(event.subject.type);
  return event.subject.id ? `${kind} …${event.subject.id.slice(-6)}` : kind;
}

/** `YYYY-MM-DD` (local) → ISO instant at the start or end of that day. */
function dayBoundary(day: string, end: boolean): string | null {
  const date = new Date(`${day}T${end ? '23:59:59.999' : '00:00:00'}`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Read-only audit log (`GET /audit/events`, `audit.read`). Filters live in the URL; results
 * are newest first and load older pages on request. There are no edit, delete or export
 * controls, by design (decision Q11).
 */
export function AuditLogView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const get = (key: string) => params.get(key) ?? '';
  const [correlation, setCorrelation] = useState(get('correlationId'));
  const [correlationError, setCorrelationError] = useState<string | null>(null);
  // Small screens: filters fold away (open when any is set) so events are visible first.
  const [filtersOpen, setFiltersOpen] = useState(params.size > 0);

  const apiQuery = useMemo(() => {
    const q = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
    for (const key of [
      'category',
      'action',
      'outcome',
      'actorUserId',
      'subjectType',
      'subjectId',
      'correlationId',
    ]) {
      const value = params.get(key);
      if (value) q.set(key, value);
    }
    const from = params.get('from') ? dayBoundary(params.get('from') ?? '', false) : null;
    const to = params.get('to') ? dayBoundary(params.get('to') ?? '', true) : null;
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    return q.toString();
  }, [params]);

  function update(changes: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
  }

  const category = get('category');
  const actions = AUDIT_ACTIONS.filter((a) => !category || a.startsWith(`${category}.`));
  const chips: { key: string; label: string; clear: Record<string, string> }[] = [];
  if (get('actorUserId')) {
    chips.push({
      key: 'actor',
      label: `By ${get('actorName') || 'selected account'}`,
      clear: { actorUserId: '', actorName: '' },
    });
  }
  if (get('subjectId')) {
    chips.push({
      key: 'subject',
      label: `About ${get('subjectName') || `${get('subjectId').slice(0, 8)}…`}`,
      clear: { subjectType: '', subjectId: '', subjectName: '' },
    });
  }
  if (get('correlationId')) {
    chips.push({
      key: 'corr',
      label: `Request ${get('correlationId').slice(0, 12)}…`,
      clear: { correlationId: '' },
    });
  }

  return (
    <div className="space-y-6">
      <PageHeading
        title="Audit log"
        description="A permanent, read-only record of sign-ins, account changes and access decisions. Times are Toronto time."
      />

      <Card>
        <div className="flex items-center justify-between border-b border-line px-4 py-2 lg:hidden">
          <span className="text-sm text-ink-muted">
            {params.size > 0 ? 'Filters applied' : 'Showing all events'}
          </span>
          <Button
            variant="ghost"
            aria-expanded={filtersOpen}
            aria-controls="audit-filters"
            onClick={() => setFiltersOpen((open) => !open)}
            icon={<Filter aria-hidden className="size-4" />}
          >
            {filtersOpen ? 'Hide filters' : 'Filters'}
          </Button>
        </div>
        <form
          aria-label="Filter audit events"
          role="search"
          id="audit-filters"
          className={cx(
            'gap-3 border-b border-line p-4 sm:grid-cols-2 lg:grid lg:grid-cols-3',
            filtersOpen ? 'grid' : 'hidden',
          )}
          onSubmit={(e) => {
            e.preventDefault();
            const value = correlation.trim();
            if (value && !CORRELATION.test(value)) {
              setCorrelationError('Paste a request reference (8–128 letters, digits, . _ : -).');
              return;
            }
            setCorrelationError(null);
            update({ correlationId: value });
          }}
        >
          <Select
            label="Area"
            value={category}
            onChange={(e) => update({ category: e.target.value, action: '' })}
            options={[
              { value: '', label: 'All areas' },
              ...AUDIT_CATEGORIES.map((c) => ({ value: c, label: AUDIT_CATEGORY_LABEL[c] ?? c })),
            ]}
          />
          <Select
            label="Event"
            value={get('action')}
            onChange={(e) => update({ action: e.target.value })}
            options={[
              { value: '', label: 'All events' },
              ...actions.map((a) => ({ value: a, label: actionLabel(a) })),
            ]}
          />
          <Select
            label="Outcome"
            value={get('outcome')}
            onChange={(e) => update({ outcome: e.target.value })}
            options={[
              { value: '', label: 'All outcomes' },
              ...AUDIT_OUTCOMES.map((o) => ({ value: o, label: AUDIT_OUTCOME[o]?.label ?? o })),
            ]}
          />
          <Field
            label="From"
            type="date"
            value={get('from')}
            max={get('to') || undefined}
            onChange={(e) => update({ from: e.target.value })}
          />
          <Field
            label="To"
            type="date"
            value={get('to')}
            min={get('from') || undefined}
            onChange={(e) => update({ to: e.target.value })}
          />
          <Field
            label="Request reference"
            hint="Shown on error messages as “Reference”. Press Enter to search."
            value={correlation}
            onChange={(e) => setCorrelation(e.target.value)}
            error={correlationError}
            maxLength={128}
            autoComplete="off"
            spellCheck={false}
          />
          {chips.length > 0 || params.size > 0 ? (
            <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-3">
              {chips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => update(chip.clear)}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-line-strong bg-surface-muted px-3 text-sm text-ink hover:bg-canvas"
                  aria-label={`Remove filter: ${chip.label}`}
                >
                  <Filter aria-hidden className="size-3.5 text-ink-subtle" />
                  {chip.label}
                  <X aria-hidden className="size-3.5 text-ink-subtle" />
                </button>
              ))}
              <Button
                variant="ghost"
                onClick={() => {
                  setCorrelation('');
                  router.replace(pathname);
                }}
              >
                Clear all filters
              </Button>
            </div>
          ) : null}
        </form>

        <AuditResults
          key={apiQuery}
          query={apiQuery}
          filtered={params.size > 0}
          onFilter={update}
        />
      </Card>
    </div>
  );
}

function AuditResults({
  query,
  filtered,
  onFilter,
}: {
  query: string;
  filtered: boolean;
  onFilter: (changes: Record<string, string>) => void;
}) {
  const first = useApiQuery(`/audit/events?${query}`, auditEventListResponseSchema);
  const [more, setMore] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [moreError, setMoreError] = useState<ApiError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<AuditEvent | null>(null);

  if (first.error) {
    if (first.error.status === 403) return <NoAccess what="the audit log" />;
    return (
      <div className="space-y-3 p-4">
        <ApiErrorAlert error={first.error} title="The audit log could not be loaded" />
        <button
          type="button"
          onClick={first.reload}
          className="text-sm font-medium text-brand-700 hover:underline"
        >
          Try again
        </button>
      </div>
    );
  }
  if (!first.data) {
    return (
      <div className="p-6">
        <Spinner label="Loading events" />
      </div>
    );
  }
  const events = [...first.data.events, ...more];
  const next = cursor === undefined ? first.data.nextCursor : cursor;

  async function loadMore() {
    if (!next) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const res = await apiRequest(`/audit/events?${query}&cursor=${encodeURIComponent(next)}`, {
        schema: auditEventListResponseSchema,
      });
      const page: AuditEventListResponse = res.data;
      setMore((current) => [...current, ...page.events]);
      setCursor(page.nextCursor);
    } catch (err) {
      setMoreError(toApiError(err));
    } finally {
      setLoadingMore(false);
    }
  }

  if (events.length === 0) {
    return (
      <EmptyState
        icon={<ScrollText aria-hidden className="size-8" />}
        title={filtered ? 'No events match these filters' : 'No events recorded yet'}
      >
        {filtered ? 'Try a wider date range or fewer filters.' : null}
      </EmptyState>
    );
  }

  return (
    <>
      <table className="hidden w-full text-left text-sm lg:table">
        <caption className="sr-only">Audit events, newest first</caption>
        <thead className="border-b border-line bg-surface-muted text-xs font-medium tracking-wide text-ink-muted uppercase">
          <tr>
            <th scope="col" className="px-4 py-3">
              Time
            </th>
            <th scope="col" className="px-4 py-3">
              Event
            </th>
            <th scope="col" className="px-4 py-3">
              By
            </th>
            <th scope="col" className="px-4 py-3">
              About
            </th>
            <th scope="col" className="px-4 py-3">
              Outcome
            </th>
            <th scope="col" className="px-4 py-3">
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {events.map((event) => {
            const outcome = AUDIT_OUTCOME[event.outcome];
            return (
              <tr key={event.id} className="hover:bg-surface-muted">
                <td className="px-4 py-3 whitespace-nowrap text-ink-muted">
                  {formatDateTime(event.occurredAt)}
                </td>
                <td className="px-4 py-3">
                  <span className="font-medium text-ink">{actionLabel(event.action)}</span>
                  <code className="block text-xs break-all text-ink-subtle">{event.action}</code>
                </td>
                <td className="px-4 py-3 text-ink">{actorText(event)}</td>
                <td className="px-4 py-3 text-ink-muted">{subjectText(event) ?? '—'}</td>
                <td className="px-4 py-3">
                  <StatusBadge tone={outcome?.tone}>{outcome?.label ?? event.outcome}</StatusBadge>
                </td>
                <td className="px-4 py-3 text-right">
                  <Button
                    variant="ghost"
                    onClick={() => setSelected(event)}
                    aria-label={`Details: ${actionLabel(event.action)}, ${formatDateTime(event.occurredAt)}`}
                  >
                    Details
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <ul className="divide-y divide-line lg:hidden">
        {events.map((event) => {
          const outcome = AUDIT_OUTCOME[event.outcome];
          const subject = subjectText(event);
          return (
            <li key={event.id}>
              <button
                type="button"
                onClick={() => setSelected(event)}
                className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-surface-muted"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{actionLabel(event.action)}</span>
                    <StatusBadge tone={outcome?.tone}>
                      {outcome?.label ?? event.outcome}
                    </StatusBadge>
                  </div>
                  <p className="text-sm text-ink-muted">
                    {actorText(event)}
                    {subject ? ` → ${subject}` : ''}
                  </p>
                  <p className="text-xs text-ink-subtle">{formatDateTime(event.occurredAt)}</p>
                </div>
                <ChevronRight aria-hidden className="mt-1 size-4 shrink-0 text-ink-subtle" />
              </button>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col items-center gap-3 border-t border-line p-4">
        {moreError ? (
          <ApiErrorAlert error={moreError} title="Older events could not be loaded" />
        ) : null}
        <p className="text-sm text-ink-muted" aria-live="polite">
          {events.length} event{events.length === 1 ? '' : 's'} shown
          {next ? '' : ' — the oldest matching event is shown'}
        </p>
        {next ? (
          <Button variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
            Load older events
          </Button>
        ) : null}
      </div>

      {selected ? (
        <EventDetails
          event={selected}
          onClose={() => setSelected(null)}
          onFilter={(changes) => {
            setSelected(null);
            onFilter(changes);
          }}
        />
      ) : null}
    </>
  );
}

function EventDetails({
  event,
  onClose,
  onFilter,
}: {
  event: AuditEvent;
  onClose: () => void;
  onFilter: (changes: Record<string, string>) => void;
}) {
  const outcome = AUDIT_OUTCOME[event.outcome];
  const detailEntries = Object.entries(event.details ?? {});
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={actionLabel(event.action)}
      description={formatDateTime(event.occurredAt)}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <dl className="divide-y divide-line text-sm">
        <DetailRow label="Outcome">
          <StatusBadge tone={outcome?.tone}>{outcome?.label ?? event.outcome}</StatusBadge>
        </DetailRow>
        <DetailRow label="Event code">
          <code className="text-xs break-all">{event.action}</code>
        </DetailRow>
        <DetailRow label="By">
          <span className="flex flex-wrap items-center gap-x-3">
            {actorText(event)}
            {event.actor.userId ? (
              <button
                type="button"
                className="text-sm font-medium text-brand-700 hover:underline"
                onClick={() =>
                  onFilter({
                    actorUserId: event.actor.userId ?? '',
                    actorName: event.actor.displayName ?? '',
                  })
                }
              >
                Show their actions
              </button>
            ) : null}
          </span>
        </DetailRow>
        {event.subject ? (
          <DetailRow label="About">
            <span className="flex flex-wrap items-center gap-x-3">
              <span>
                {subjectText(event)}{' '}
                <span className="text-ink-subtle">({subjectKind(event.subject.type)})</span>
              </span>
              {event.subject.id ? (
                <button
                  type="button"
                  className="text-sm font-medium text-brand-700 hover:underline"
                  onClick={() =>
                    onFilter({
                      subjectType: event.subject?.type ?? '',
                      subjectId: event.subject?.id ?? '',
                      subjectName: event.subject?.displayName ?? '',
                    })
                  }
                >
                  Show events about this
                </button>
              ) : null}
            </span>
          </DetailRow>
        ) : null}
        {event.reason ? <DetailRow label="Reason">{event.reason}</DetailRow> : null}
        <DetailRow label="Source">
          {event.source === 'API'
            ? 'Web app or API'
            : event.source === 'CLI'
              ? 'Operator command'
              : 'IOK HRMS'}
        </DetailRow>
        {event.approximateIp ? (
          <DetailRow label="Network (approximate)">{event.approximateIp}</DetailRow>
        ) : null}
        {event.correlationId ? (
          <DetailRow label="Request reference">
            <span className="flex flex-wrap items-center gap-x-3">
              <code className="text-xs break-all">{event.correlationId}</code>
              <button
                type="button"
                className="text-sm font-medium text-brand-700 hover:underline"
                onClick={() => onFilter({ correlationId: event.correlationId ?? '' })}
              >
                Show this request
              </button>
            </span>
          </DetailRow>
        ) : null}
        <DetailRow label="Event ID">
          <code className="text-xs break-all">{event.id}</code>
        </DetailRow>
      </dl>
      {detailEntries.length > 0 ? (
        <div>
          <h3 className="mb-1.5 text-sm font-semibold text-ink">Recorded details</h3>
          <p className="mb-2 text-xs text-ink-subtle">
            Secrets are removed before events are stored and again when shown.
          </p>
          <dl className="divide-y divide-line rounded-control border border-line bg-surface-muted text-sm">
            {detailEntries.map(([key, value]) => (
              <div key={key} className="grid gap-1 px-3 py-2 sm:grid-cols-[10rem_1fr]">
                <dt className="font-mono text-xs text-ink-muted">{key}</dt>
                <dd className="min-w-0 font-mono text-xs break-all text-ink">
                  {typeof value === 'string' ? value : JSON.stringify(value)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </Dialog>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 first:pt-0 sm:grid-cols-[11rem_1fr]">
      <dt className="text-ink-muted">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </div>
  );
}
