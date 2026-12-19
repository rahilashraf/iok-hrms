'use client';

import {
  ATTENDANCE_APPROVAL_BATCH_MAX,
  ATTENDANCE_APPROVAL_RANGE_DAYS_MAX,
  ATTENDANCE_APPROVAL_ROUTES,
  ATTENDANCE_APPROVAL_STATUSES,
  attendanceApprovalListSchema,
  type AttendanceApprovalListItem,
  type AttendanceApprovalResultItem,
} from '@iok/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useMemo, useState } from 'react';
import { useProgramOptions } from '@/components/scheduling/schedule-ui';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { APPROVAL_STATUS, decisionBlocker, itemKey } from '@/lib/attendance-approvals';
import { rangeProblem, recentRange } from '@/lib/attendance-review';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { type ApprovalPending, ApprovalDialogs, ResultsSummary } from './approval-actions';
import { ApprovalItem } from './approval-item';
import { CursorPager, ReviewError, useCursorStack } from './review-ui';
import { usePersonNames } from './use-person-names';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Filters {
  readonly from: string;
  readonly to: string;
  readonly status: '' | (typeof ATTENDANCE_APPROVAL_STATUSES)[number];
  readonly programId: string;
}

/**
 * Attendance approvals queue (FRONTEND-AND-UX §2.6; API-CONTRACTS §9). The API lists only the
 * assignment-days the reader covers on each date, with age protection applied, and decides every
 * approval. The queue shows exactly what came back, with no counts or totals. Days are approved
 * or rejected in batches against the figures the reviewer saw; each day's result is shown with
 * it, and a day that changed is refreshed and never approved silently. `?personId=` narrows the
 * queue to one Person (an unknown or hidden Person is an empty list).
 */
export function ApprovalsQueue() {
  const { perms, userId } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = todayInToronto();
  const org = perms.hasOrg('attendance.read');
  const canApprove = perms.hasUnit('attendance.approve');
  const orgApprover = perms.hasOrg('attendance.approve');
  const canReopen = perms.hasOrg('attendance.reopen');
  const { programs, loading: programsLoading } = useProgramOptions();
  const personParam = params.get('personId');
  const personId = personParam && UUID.test(personParam) ? personParam.toLowerCase() : null;

  const initial: Filters = { ...recentRange(today), status: 'PENDING', programId: '' };
  const [draft, setDraft] = useState<Filters>(initial);
  const [applied, setApplied] = useState<Filters>(initial);
  const [draftProblem, setDraftProblem] = useState<string | null>(null);
  const pages = useCursorStack();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ApprovalPending | null>(null);
  const [results, setResults] = useState<
    ReadonlyMap<string, { result: AttendanceApprovalResultItem; hash: string | undefined }>
  >(new Map());
  const [batch, setBatch] = useState<{
    results: readonly AttendanceApprovalResultItem[];
    replayed: boolean;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const list = useApiQuery(
    `${ATTENDANCE_APPROVAL_ROUTES.list}${queryString({
      from: applied.from,
      to: applied.to,
      status: applied.status || undefined,
      programId: applied.programId || undefined,
      personId: personId ?? undefined,
      limit: 50,
      cursor: pages.cursor,
    })}`,
    attendanceApprovalListSchema,
  );
  const items = useMemo(
    () => (list.loading ? [] : (list.data?.items ?? [])),
    [list.data, list.loading],
  );
  const personName = usePersonNames(items.map((i) => i.personId));
  const assignmentName = useAssignmentNames(
    items.map((i) => i.assignmentId),
    applied.programId || null,
  );
  const decidable = (i: AttendanceApprovalListItem) => canApprove && decisionBlocker(i) === null;
  const selectable = items.filter(decidable);
  const chosen = selectable
    .filter((i) => selected.has(itemKey(i)))
    .slice(0, ATTENDANCE_APPROVAL_BATCH_MAX);

  const clearOutcomes = () => {
    setSelected(new Set());
    setResults(new Map());
    setBatch(null);
    setNotice(null);
  };
  const apply = (e: FormEvent) => {
    e.preventDefault();
    const p = rangeProblem(draft.from, draft.to, ATTENDANCE_APPROVAL_RANGE_DAYS_MAX);
    setDraftProblem(p);
    if (p) return;
    setApplied(draft);
    pages.reset();
    clearOutcomes();
  };
  const toggle = (key: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const name = (id: string) => personName(id) ?? 'Person';
  const assignment = (id: string) => {
    const n = assignmentName(id);
    return n ? `${n.positionTitle} · ${n.programName}` : 'Assignment';
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Attendance approvals"
        description="Approve or reject each person’s attendance for an assignment and day. Each decision is checked against the figures you saw. An approved day is settled only when nothing is pending and its figures are unchanged."
      />
      <Card>
        <CardHeader title="Filters" />
        <CardBody>
          <form onSubmit={apply} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" noValidate>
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
              label="Decision"
              value={draft.status}
              onChange={(e) => setDraft({ ...draft, status: e.target.value as Filters['status'] })}
              options={[
                { value: '', label: 'All' },
                ...ATTENDANCE_APPROVAL_STATUSES.map((s) => ({
                  value: s,
                  label: APPROVAL_STATUS[s].label,
                })),
              ]}
            />
            <Select
              label="Program"
              value={draft.programId}
              disabled={programsLoading}
              onChange={(e) => setDraft({ ...draft, programId: e.target.value })}
              options={[
                { value: '', label: org ? 'All programs' : 'All you can see' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <div className="sm:col-span-2 lg:col-span-4">
              <Button type="submit">Show days</Button>
            </div>
          </form>
          {personId ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <span>
                Showing one person: <strong>{personName(personId) ?? 'Person'}</strong>
              </span>
              <Button
                variant="ghost"
                onClick={() => {
                  clearOutcomes();
                  pages.reset();
                  router.replace(pathname);
                }}
              >
                Show everyone
              </Button>
            </div>
          ) : null}
        </CardBody>
      </Card>

      {notice ? (
        <Alert tone="success" title={notice}>
          <Button variant="secondary" className="mt-2" onClick={() => setNotice(null)}>
            Close
          </Button>
        </Alert>
      ) : null}
      {batch ? <ResultsSummary results={batch.results} replayed={batch.replayed} /> : null}

      {list.error && !list.loading ? (
        <ReviewError read error={list.error} onRefresh={list.reload} />
      ) : list.loading || !list.data ? (
        <Spinner label="Loading approvals" />
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {selectable.length > 0 ? (
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-5"
                    checked={chosen.length === selectable.length}
                    onChange={(e) =>
                      setSelected(e.target.checked ? new Set(selectable.map(itemKey)) : new Set())
                    }
                  />
                  Select all days ready for a decision on this page
                </label>
                <Button
                  disabled={chosen.length === 0}
                  onClick={() => setPending({ kind: 'APPROVE', items: chosen })}
                >
                  Approve selected ({chosen.length})
                </Button>
                <Button
                  variant="secondary"
                  disabled={chosen.length === 0}
                  onClick={() => setPending({ kind: 'REJECT', items: chosen })}
                >
                  Reject selected ({chosen.length})
                </Button>
              </div>
            ) : null}
            {items.length === 0 ? (
              <p className="text-sm text-ink-muted">No days match these filters.</p>
            ) : (
              <ul className="divide-y divide-line" aria-label="Attendance days">
                {items.map((item) => {
                  const key = itemKey(item);
                  const title = `${name(item.personId)} · ${assignment(item.assignmentId)}`;
                  return (
                    <ApprovalItem
                      key={key}
                      item={item}
                      me={userId}
                      title={title}
                      result={results.get(key)?.result}
                      resultHash={results.get(key)?.hash}
                      select={
                        decidable(item) ? (
                          <input
                            type="checkbox"
                            className="mt-1 size-5 shrink-0"
                            aria-label={`Select ${title}, ${formatCalendarDate(item.date)}`}
                            checked={selected.has(key)}
                            onChange={(e) => toggle(key, e.target.checked)}
                          />
                        ) : selectable.length > 0 ? (
                          <span className="size-5 shrink-0" aria-hidden />
                        ) : null
                      }
                      canDecide={canApprove}
                      canReopen={canReopen}
                      orgApprover={orgApprover}
                      showDayLink
                      onDecide={(kind) => setPending({ kind, items: [item] })}
                      onReopen={() => setPending({ kind: 'REOPEN', item })}
                      onOverride={() => setPending({ kind: 'OVERRIDE', item })}
                    />
                  );
                })}
              </ul>
            )}
            <CursorPager
              hasPrevious={pages.hasPrevious}
              nextCursor={list.data.nextCursor}
              shown={items.length}
              onPrevious={() => {
                pages.previous();
                clearOutcomes();
              }}
              onNext={(c) => {
                pages.next(c);
                clearOutcomes();
              }}
            />
          </CardBody>
        </Card>
      )}

      <ApprovalDialogs
        pending={pending}
        onClose={() => setPending(null)}
        onRefresh={list.reload}
        onResults={(res, replayed, sentHashes) => {
          setResults((prev) => {
            const next = new Map(prev);
            for (const r of res) {
              const k = itemKey(r);
              next.set(k, { result: r, hash: sentHashes.get(k) });
            }
            return next;
          });
          setBatch({ results: res, replayed });
          setSelected(new Set());
          setNotice(null);
          list.reload();
        }}
        onReopened={() => {
          setNotice('Decision reopened. The day is awaiting a new decision.');
          setResults(new Map());
          setBatch(null);
          list.reload();
        }}
      />
    </div>
  );
}
