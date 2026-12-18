'use client';

import {
  ATTENDANCE_EXCEPTION_ALL_STATUSES,
  ATTENDANCE_EXCEPTION_RANGE_DAYS_MAX,
  ATTENDANCE_EXCEPTION_ROUTES,
  ATTENDANCE_EXCEPTION_TYPES,
  attendanceExceptionBulkResultSchema,
  attendanceExceptionListSchema,
  type AttendanceExceptionBulkResult,
  type AttendanceExceptionItem,
} from '@iok/contracts';
import Link from 'next/link';
import { type FormEvent, useMemo, useState } from 'react';
import { useProgramOptions } from '@/components/scheduling/schedule-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { apiRequest } from '@/lib/api-client';
import { EXCEPTION_LABELS, EXCEPTION_SEVERITY } from '@/lib/attendance';
import {
  BULK_OUTCOME,
  EXCEPTION_REVIEW_STATUS,
  EXCEPTION_VISIBILITY,
  rangeProblem,
  recentRange,
} from '@/lib/attendance-review';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { CursorPager, ReasonDialog, ReviewError, useCursorStack } from './review-ui';
import { usePersonNames } from './use-person-names';

interface Filters {
  readonly from: string;
  readonly to: string;
  readonly status: (typeof ATTENDANCE_EXCEPTION_ALL_STATUSES)[number];
  readonly type: string;
  readonly programId: string;
}

/**
 * Exception review queue (FRONTEND-AND-UX §2.5; API-CONTRACTS §7). The API decides which
 * exceptions each reader sees and how much (FULL, SCOPED or MINIMAL); the queue shows exactly
 * that, with no counts or totals. Program and supervisor readers review one program at a time
 * (the API requires it). Bulk dismissal is offered for open, information-only items, with one
 * reason; the API decides each item and reports each outcome.
 */
export function ExceptionsQueue() {
  const { perms, csrfToken } = useSession();
  const today = todayInToronto();
  const org = perms.hasOrg('attendance.read');
  const canManage = perms.hasUnit('attendance.manage');
  const { programs, loading: programsLoading } = useProgramOptions();
  const initial: Filters = { ...recentRange(today), status: 'OPEN', type: '', programId: '' };
  const [draft, setDraft] = useState<Filters>(initial);
  const [applied, setApplied] = useState<Filters>(initial);
  const [draftProblem, setDraftProblem] = useState<string | null>(null);
  const pages = useCursorStack();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkResult, setBulkResult] = useState<AttendanceExceptionBulkResult | null>(null);

  const needsProgram = !org && !applied.programId;
  const path = needsProgram
    ? null
    : `${ATTENDANCE_EXCEPTION_ROUTES.list}${queryString({
        from: applied.from,
        to: applied.to,
        status: applied.status,
        type: applied.type || undefined,
        programId: applied.programId || undefined,
        cursor: pages.cursor,
      })}`;
  const list = useApiQuery(path, attendanceExceptionListSchema);
  const items = useMemo(
    () => (list.loading ? [] : (list.data?.items ?? [])),
    [list.data, list.loading],
  );
  const names = usePersonNames(items.map((i) => i.personId));
  const dismissable = (i: AttendanceExceptionItem) =>
    canManage && i.status === 'OPEN' && i.severity === 'INFO';
  const selectable = items.filter(dismissable);
  const chosen = selectable.filter((i) => selected.has(i.id));

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const p = rangeProblem(draft.from, draft.to, ATTENDANCE_EXCEPTION_RANGE_DAYS_MAX);
    setDraftProblem(p);
    if (p) return;
    setApplied(draft);
    pages.reset();
    setSelected(new Set());
    setBulkResult(null);
  };
  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const label = (personId: string) => names(personId) ?? 'Person';

  return (
    <div className="space-y-5">
      <PageHeading
        title="Attendance exceptions"
        description="Records that need attention. Resolve or dismiss each one with a reason; the reason is kept in the audit trail."
      />
      <Card>
        <CardHeader title="Filters" />
        <CardBody>
          <form onSubmit={apply} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" noValidate>
            <Field
              label="From"
              type="date"
              value={draft.from}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            />
            <Field
              label="To"
              type="date"
              value={draft.to}
              max={today}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
              error={draftProblem ?? undefined}
            />
            <Select
              label="Status"
              value={draft.status}
              onChange={(e) => setDraft({ ...draft, status: e.target.value as Filters['status'] })}
              options={ATTENDANCE_EXCEPTION_ALL_STATUSES.map((s) => ({
                value: s,
                label: EXCEPTION_REVIEW_STATUS[s].label,
              }))}
            />
            <Select
              label="Type"
              value={draft.type}
              onChange={(e) => setDraft({ ...draft, type: e.target.value })}
              options={[
                { value: '', label: 'All types' },
                ...ATTENDANCE_EXCEPTION_TYPES.map((t) => ({
                  value: t,
                  label: EXCEPTION_LABELS[t],
                })),
              ]}
            />
            <Select
              label="Program"
              value={draft.programId}
              disabled={programsLoading}
              hint={org ? undefined : 'Required: review one program at a time.'}
              onChange={(e) => setDraft({ ...draft, programId: e.target.value })}
              options={[
                { value: '', label: org ? 'All programs' : 'Choose a program…' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <div className="sm:col-span-2 lg:col-span-5">
              <Button type="submit">Show exceptions</Button>
            </div>
          </form>
        </CardBody>
      </Card>

      {bulkResult ? <BulkResult result={bulkResult} onDone={() => setBulkResult(null)} /> : null}

      {needsProgram ? (
        <Alert tone="info" title="Choose a program">
          {programs.length === 0 && !programsLoading
            ? 'No program is available to you here. Your access covers the people you supervise; ask an administrator which program to review.'
            : 'Choose one of your programs, then select Show exceptions.'}
        </Alert>
      ) : list.error && !list.loading ? (
        <ReviewError read error={list.error} onRefresh={list.reload} />
      ) : list.loading || !list.data ? (
        <Spinner label="Loading exceptions" />
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {canManage && selectable.length > 0 ? (
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-5"
                    checked={chosen.length === selectable.length}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked ? new Set(selectable.map((i) => i.id)) : new Set(),
                      )
                    }
                  />
                  Select all information-only items on this page
                </label>
                <Button
                  variant="secondary"
                  disabled={chosen.length === 0}
                  onClick={() => setBulkOpen(true)}
                >
                  Dismiss selected ({chosen.length})
                </Button>
              </div>
            ) : null}
            {items.length === 0 ? (
              <p className="text-sm text-ink-muted">No exceptions match these filters.</p>
            ) : (
              <ul className="divide-y divide-line" aria-label="Exceptions">
                {items.map((item) => (
                  <li key={item.id} className="flex items-start gap-3 py-3">
                    {dismissable(item) ? (
                      <input
                        type="checkbox"
                        className="mt-1 size-5 shrink-0"
                        aria-label={`Select ${EXCEPTION_LABELS[item.type]}, ${label(item.personId)}, ${formatCalendarDate(item.localDate)}`}
                        checked={selected.has(item.id)}
                        onChange={(e) => toggle(item.id, e.target.checked)}
                      />
                    ) : canManage && selectable.length > 0 ? (
                      <span className="size-5 shrink-0" aria-hidden />
                    ) : null}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/attendance/exceptions/${item.id}`}
                          className="font-medium text-brand-700 hover:underline [overflow-wrap:anywhere]"
                        >
                          {EXCEPTION_LABELS[item.type]}
                        </Link>
                        <StatusBadge tone={EXCEPTION_REVIEW_STATUS[item.status].tone}>
                          {EXCEPTION_REVIEW_STATUS[item.status].label}
                        </StatusBadge>
                        <StatusBadge tone={EXCEPTION_SEVERITY[item.severity].tone} wrap>
                          {EXCEPTION_SEVERITY[item.severity].label}
                        </StatusBadge>
                      </div>
                      <p className="text-sm text-ink-muted [overflow-wrap:anywhere]">
                        {label(item.personId)} · {formatCalendarDate(item.localDate)}
                        {EXCEPTION_VISIBILITY[item.visibility]
                          ? ` · ${EXCEPTION_VISIBILITY[item.visibility]}`
                          : ''}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <CursorPager
              hasPrevious={pages.hasPrevious}
              nextCursor={list.data.nextCursor}
              shown={items.length}
              onPrevious={() => {
                pages.previous();
                setSelected(new Set());
              }}
              onNext={(c) => {
                pages.next(c);
                setSelected(new Set());
              }}
            />
          </CardBody>
        </Card>
      )}

      <ReasonDialog
        open={bulkOpen}
        title={`Dismiss ${chosen.length} information-only ${chosen.length === 1 ? 'item' : 'items'}`}
        description="The same reason is recorded for each item. Each item is checked on its own; the result for each is shown afterwards."
        submitLabel="Dismiss"
        onClose={() => setBulkOpen(false)}
        onRefresh={list.reload}
        onSubmit={async (reason, run) => {
          const res = await run(() =>
            apiRequest(ATTENDANCE_EXCEPTION_ROUTES.bulkDismiss, {
              method: 'POST',
              csrfToken,
              body: { items: chosen.map((i) => ({ id: i.id, version: i.version })), reason },
              schema: attendanceExceptionBulkResultSchema,
            }),
          );
          if (!res) return false;
          setBulkResult(res.data);
          setSelected(new Set());
          list.reload();
          return true;
        }}
      />
    </div>
  );
}

function BulkResult({
  result,
  onDone,
}: {
  result: AttendanceExceptionBulkResult;
  onDone: () => void;
}) {
  const counts = new Map<string, number>();
  for (const r of result.results) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
  const dismissed = counts.get('DISMISSED') ?? 0;
  const others = [...counts].filter(([o]) => o !== 'DISMISSED');
  return (
    <Alert tone={others.length === 0 ? 'success' : 'warning'} title={`${dismissed} dismissed`}>
      {others.length > 0 ? (
        <ul className="list-disc pl-5">
          {others.map(([outcome, n]) => (
            <li key={outcome}>
              {n} {BULK_OUTCOME[outcome as keyof typeof BULK_OUTCOME].label.toLowerCase()}
            </li>
          ))}
        </ul>
      ) : null}
      {others.length > 0 ? (
        <p className="mt-1">
          Items that were not dismissed are unchanged. The list has been refreshed.
        </p>
      ) : null}
      <Button variant="secondary" className="mt-2" onClick={onDone}>
        Close
      </Button>
    </Alert>
  );
}
