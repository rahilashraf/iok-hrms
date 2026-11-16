'use client';

import {
  COVERAGE_ROUTES,
  type CoverageAssignment,
  type CoverageBoardResponse,
  coverageBoardResponseSchema,
  type CoverageRequirement,
  SCHEDULE_MAX_RANGE_DAYS,
} from '@iok/contracts';
import { CalendarDays, Send, UserPlus } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { apiRequest, type ApiError, authRedirectFor } from '@/lib/api-client';
import {
  coverageState,
  fillLabel,
  pendingFillLabel,
  publishedGap,
  workingDiffers,
  intervalText,
  liveCoverage,
  PAY_ARRANGEMENT_LABEL,
  REASON_CATEGORY_LABEL,
  releasePublished,
  requirementState,
  COVERAGE_WARNING_LABEL,
} from '@/lib/coverage';
import { todayInToronto } from '@/lib/format';
import { addDays, daysBetween, formatLongDate, isDate } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { toApiError } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import {
  CancelCoverageDialog,
  CandidatePickerDialog,
  ReleaseCoverageDialog,
  ReleaseRequirementDialog,
  StageCoverageDialog,
  WithdrawRequirementDialog,
} from './coverage-dialogs';
import { ScheduleError, useProgramOptions } from './schedule-ui';

/** The board's state filter (brief §3; G8: only the request and fill states exist). */
const STATE_OPTIONS = [
  { value: '', label: 'All active requests' },
  { value: 'EXPLORING', label: 'Exploring cover' },
  { value: 'RELEASED', label: 'Released (any fill)' },
  { value: 'OPEN', label: 'Uncovered (nobody yet)' },
  { value: 'PARTIALLY_COVERED', label: 'Partly covered' },
  { value: 'COVERED', label: 'Fully covered' },
];

const BOARD_PAGE = 100;

type Action =
  | { kind: 'release'; q: CoverageRequirement }
  | { kind: 'withdraw'; q: CoverageRequirement }
  | { kind: 'pick'; q: CoverageRequirement }
  | { kind: 'stage'; c: CoverageAssignment }
  | { kind: 'release-cover'; c: CoverageAssignment }
  | { kind: 'cancel-cover'; c: CoverageAssignment };

/** Loads every page up to a bound (no unbounded loading, brief §17). */
export function useCoverageBoard(
  query: {
    programId: string;
    from: string;
    to: string;
    state: string;
  } | null,
) {
  const router = useRouter();
  const [nonce, setNonce] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    items: CoverageRequirement[] | null;
    next: string | null;
    error: ApiError | null;
  }>({ key: '', items: null, next: null, error: null });
  const [more, setMore] = useState(false);
  const base = query ? JSON.stringify(query) : null;
  const key = base ? `${base}#${nonce}` : '';

  const page = useCallback(
    async (cursor: string | null, signal?: AbortSignal): Promise<CoverageBoardResponse | null> => {
      if (!query) return null;
      const res = await apiRequest(
        `${COVERAGE_ROUTES.board}${queryString({
          programId: query.programId,
          from: query.from,
          to: query.to,
          ...(query.state ? { state: query.state } : {}),
          limit: BOARD_PAGE,
          ...(cursor ? { cursor } : {}),
        })}`,
        { schema: coverageBoardResponseSchema, signal },
      );
      return res.data;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `base` identifies the query
    [base],
  );

  useEffect(() => {
    if (!base) return;
    const controller = new AbortController();
    page(null, controller.signal)
      .then((data) => {
        if (data) setResult({ key, items: data.items, next: data.nextCursor, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const to = authRedirectFor(err);
        if (to) router.replace(to);
        else setResult((r) => ({ ...r, key, error: toApiError(err) }));
      });
    return () => controller.abort();
  }, [base, key, page, router]);

  const loadMore = async () => {
    if (!result.next) return;
    setMore(true);
    try {
      const data = await page(result.next);
      if (data) {
        setResult((r) => ({
          ...r,
          items: [...(r.items ?? []), ...data.items],
          next: data.nextCursor,
        }));
      }
    } catch (err) {
      setResult((r) => ({ ...r, error: toApiError(err) }));
    } finally {
      setMore(false);
    }
  };

  return {
    items: result.items,
    hasMore: result.next !== null,
    error: result.error,
    loading: (base !== null && result.key !== key) || more,
    more: loadMore,
    reload: () => setNonce((n) => n + 1),
  };
}

function Interval({
  i,
  tone,
}: {
  i: { localStartTime: string; localEndTime: string };
  tone: string;
}) {
  return (
    <span className={`inline-flex rounded-control border px-2 py-0.5 text-xs font-medium ${tone}`}>
      {intervalText(i)}
    </span>
  );
}

function CoverageRow({
  c,
  canManage,
  act,
}: {
  c: CoverageAssignment;
  canManage: boolean;
  act: (a: Action) => void;
}) {
  const state = coverageState(c);
  return (
    <li className="flex flex-col gap-2 py-2 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-1">
        <p className="text-sm text-ink">
          <span className="font-medium [overflow-wrap:anywhere]">
            {c.substituteWithheld || !c.substitute
              ? 'A substitute you cannot see'
              : c.substitute.displayName}
          </span>{' '}
          <span className="text-ink-muted">· {intervalText(c.interval)}</span>
        </p>
        <div className="flex flex-wrap gap-1">
          <StatusBadge tone={state.tone} wrap>
            {state.label}
          </StatusBadge>
          {c.payArrangement ? (
            <StatusBadge tone="neutral">{PAY_ARRANGEMENT_LABEL[c.payArrangement]}</StatusBadge>
          ) : null}
          {(c.eligibility?.warnings ?? []).map((w) => (
            <StatusBadge key={w} tone="warning" wrap>
              {COVERAGE_WARNING_LABEL[w].title}
            </StatusBadge>
          ))}
          {(c.eligibility?.refusals.length ?? 0) > 0 ? (
            <StatusBadge tone="danger">Not eligible now</StatusBadge>
          ) : null}
          {(c.conflicts ?? []).some((x) => !x.authorized) ? (
            <StatusBadge tone="warning">Needs overlap approval</StatusBadge>
          ) : null}
        </div>
        <p className="text-xs text-ink-muted">{state.help}</p>
      </div>
      {canManage ? (
        <div className="flex flex-wrap gap-2 sm:justify-end">
          {c.status === 'PROPOSED' ? (
            <Button
              className="min-h-9 px-3"
              variant="secondary"
              onClick={() => act({ kind: 'stage', c })}
            >
              Make draft
            </Button>
          ) : null}
          {c.status === 'PROPOSED' || c.status === 'DRAFT' ? (
            <Button
              className="min-h-9 px-3"
              variant="ghost"
              onClick={() => act({ kind: 'cancel-cover', c })}
            >
              Remove
            </Button>
          ) : null}
          {c.status === 'CONFIRMED' && c.publishedStatus === 'CONFIRMED' ? (
            <Button
              className="min-h-9 px-3"
              variant="ghost"
              onClick={() => act({ kind: 'release-cover', c })}
            >
              Release substitute
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function RequirementCard({
  q,
  programName,
  canManage,
  act,
}: {
  q: CoverageRequirement;
  programName: string | null;
  canManage: boolean;
  act: (a: Action) => void;
}) {
  const state = requirementState(q);
  const fill = fillLabel(q);
  const pendingFill = pendingFillLabel(q);
  const coverage = liveCoverage(q);
  const active = q.releaseState === 'EXPLORING' || q.releaseState === 'RELEASED';
  const edge =
    q.releaseState === 'EXPLORING'
      ? 'border-l-info-700'
      : publishedGap(q)
        ? 'border-l-danger-700'
        : q.releaseState === 'RELEASED'
          ? q.fill === 'COVERED' && !workingDiffers(q)
            ? 'border-l-success-700'
            : 'border-l-warning-700'
          : 'border-l-line';
  return (
    <li className={`rounded-card border border-line border-l-4 bg-surface p-4 ${edge}`}>
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-ink">
            <span className="[overflow-wrap:anywhere]">{q.holder.displayName}</span>
            <span className="text-ink-muted">
              {' '}
              · {formatLongDate(q.localDate)} · {intervalText(q.interval)}
            </span>
          </p>
          <p className="text-sm text-ink-muted">
            {programName ?? 'Program'}
            {q.reasonCategory ? ` · ${REASON_CATEGORY_LABEL[q.reasonCategory]}` : ''}
          </p>
          <div className="flex flex-wrap gap-1">
            <StatusBadge tone={state.tone} wrap>
              {state.label}
            </StatusBadge>
            {fill ? <StatusBadge tone={fill.tone}>{fill.label}</StatusBadge> : null}
            {pendingFill ? (
              <StatusBadge tone={pendingFill.tone} wrap>
                {pendingFill.label}
              </StatusBadge>
            ) : null}
            {q.pending ? <StatusBadge tone="info">Changes not yet published</StatusBadge> : null}
            {q.selfPrepared ? (
              <StatusBadge tone="neutral">Prepared by someone involved</StatusBadge>
            ) : null}
          </div>
          <p className="text-xs text-ink-muted">{state.help}</p>
        </div>
        {canManage && active ? (
          <div className="flex flex-wrap gap-2 md:justify-end">
            <Button
              className="min-h-9 px-3"
              icon={<UserPlus aria-hidden className="size-4" />}
              onClick={() => act({ kind: 'pick', q })}
            >
              {q.releaseState === 'EXPLORING' ? 'Propose a substitute' : 'Find a substitute'}
            </Button>
            {q.releaseState === 'EXPLORING' ? (
              <Button
                className="min-h-9 px-3"
                variant="secondary"
                onClick={() => act({ kind: 'release', q })}
              >
                Release the holder
              </Button>
            ) : null}
            <Button
              className="min-h-9 px-3"
              variant="ghost"
              onClick={() => act({ kind: 'withdraw', q })}
            >
              Withdraw
            </Button>
          </div>
        ) : null}
      </div>

      {releasePublished(q) && (q.published?.uncovered.length ?? 0) > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-1 text-sm">
          <span className="font-medium text-danger-700">Uncovered:</span>
          {q.published?.uncovered.map((u) => (
            <Interval
              key={u.startAt}
              i={u}
              tone="border-danger-700/30 bg-danger-50 text-danger-700"
            />
          ))}
        </div>
      ) : null}
      {q.releaseState === 'RELEASED' && workingDiffers(q) ? (
        <div className="mt-2 flex flex-wrap items-center gap-1 text-sm">
          <span className="font-medium text-warning-700">
            {q.uncovered.length > 0 ? 'Uncovered once published:' : 'Fully covered once published.'}
          </span>
          {q.uncovered.map((u) => (
            <Interval
              key={u.startAt}
              i={u}
              tone="border-warning-700/30 bg-warning-50 text-warning-700"
            />
          ))}
        </div>
      ) : null}

      {coverage.length > 0 ? (
        <div className="mt-3 border-t border-line pt-2">
          <p className="text-xs font-medium tracking-wide text-ink-muted uppercase">Cover</p>
          <ul className="divide-y divide-line">
            {coverage.map((c) => (
              <CoverageRow key={c.id} c={c} canManage={canManage} act={act} />
            ))}
          </ul>
        </div>
      ) : active ? (
        <p className="mt-3 text-sm text-ink-muted">No substitute yet.</p>
      ) : null}

      {q.undeliverable && q.undeliverable.count > 0 ? (
        <p className="mt-2 text-xs text-ink-muted">
          {q.undeliverable.count} person{q.undeliverable.count === 1 ? '' : 's'} involved cannot see
          in-app notices; tell them another way after publishing.
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-3 text-sm">
        <Link
          className="inline-flex min-h-6 items-center gap-1 text-brand-700 underline-offset-2 hover:underline"
          href={`/scheduling/calendar${queryString({ date: q.localDate, view: 'day', program: q.programId })}`}
        >
          <CalendarDays aria-hidden className="size-4" /> Open the duty in the calendar
        </Link>
        {q.pending || coverage.some((c) => c.pending) ? (
          <Link
            className="inline-flex min-h-6 items-center gap-1 text-brand-700 underline-offset-2 hover:underline"
            href={`/scheduling/publication${queryString({ program: q.programId, from: q.localDate, to: q.localDate })}`}
          >
            <Send aria-hidden className="size-4" /> Review and publish
          </Link>
        ) : null}
      </div>
    </li>
  );
}

/** Renders the dialog for one board action (shared with the duty drawer). */
export function CoverageActionDialog({
  action,
  onClose,
  onDone,
  onReload,
}: {
  action: Action | null;
  onClose: () => void;
  onDone: (message: string) => void;
  /** Close and reload after a `409` (UX review #2). */
  onReload: () => void;
}) {
  if (!action) return null;
  const common = { onClose, onDone, onReload };
  switch (action.kind) {
    case 'release':
      return <ReleaseRequirementDialog requirement={action.q} {...common} />;
    case 'withdraw':
      return <WithdrawRequirementDialog requirement={action.q} {...common} />;
    case 'pick':
      return <CandidatePickerDialog requirement={action.q} {...common} />;
    case 'stage':
      return <StageCoverageDialog coverage={action.c} {...common} />;
    case 'release-cover':
      return <ReleaseCoverageDialog coverage={action.c} {...common} />;
    case 'cancel-cover':
      return <CancelCoverageDialog coverage={action.c} {...common} />;
  }
}

export type CoverageAction = Action;

/**
 * The Coverage Board (brief §3). A program is required (G6); the range is at most 93 days; the
 * API filters every request and field for the caller (names withheld, pay terms only with
 * `schedules.read_coverage_terms`, reason categories only with working access, notes never).
 */
export function CoverageBoard() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms } = useSession();
  const { programs } = useProgramOptions();
  const today = todayInToronto();
  const programId = params.get('program') ?? '';
  const from = isDate(params.get('from') ?? '') ? (params.get('from') as string) : today;
  const to = isDate(params.get('to') ?? '') ? (params.get('to') as string) : addDays(from, 13);
  const state = params.get('state') ?? '';
  const [form, setForm] = useState({ programId, from, to, state });
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [status, setStatus] = useState('');
  const statusRef = useRef<HTMLDivElement>(null);
  const query = useMemo(
    () => (programId ? { programId, from, to, state } : null),
    [programId, from, to, state],
  );
  const board = useCoverageBoard(query);
  const canManage = perms.hasUnit('schedules.manage');
  const programName = programs.find((p) => p.id === programId)?.name ?? null;

  function apply() {
    if (!form.programId) {
      setRangeError('Choose a program.');
      return;
    }
    if (!isDate(form.from) || !isDate(form.to) || form.to < form.from) {
      setRangeError('Enter a valid date range (the end must not be before the start).');
      return;
    }
    if (daysBetween(form.from, form.to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      setRangeError(`The range is at most ${SCHEDULE_MAX_RANGE_DAYS} days.`);
      return;
    }
    setRangeError(null);
    const next = new URLSearchParams();
    next.set('program', form.programId);
    next.set('from', form.from);
    next.set('to', form.to);
    if (form.state) next.set('state', form.state);
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  }

  const counts = useMemo(() => {
    const items = board.items ?? [];
    return {
      exploring: items.filter((q) => q.releaseState === 'EXPLORING').length,
      uncovered: items.filter(publishedGap).length,
      pending: items.filter((q) => q.pending || q.coverage.some((c) => c.pending)).length,
    };
  }, [board.items]);

  return (
    <div className="space-y-5">
      <PageHeading
        title="Coverage Board"
        description="Duties that need cover: what is being explored, who is released, who covers and what is still open."
      />
      <Card>
        <CardBody>
          <form
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 lg:items-end"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              apply();
            }}
          >
            <Select
              label="Program"
              value={form.programId}
              onChange={(e) => setForm({ ...form, programId: e.target.value })}
              options={[
                { value: '', label: 'Choose a program' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <Field
              label="From"
              type="date"
              value={form.from}
              onChange={(e) => setForm({ ...form, from: e.target.value })}
            />
            <Field
              label="To"
              type="date"
              value={form.to}
              onChange={(e) => setForm({ ...form, to: e.target.value })}
            />
            <Select
              label="State"
              value={form.state}
              onChange={(e) => setForm({ ...form, state: e.target.value })}
              options={STATE_OPTIONS}
            />
            <Button type="submit" loading={board.loading}>
              Show requests
            </Button>
          </form>
          {rangeError ? (
            <div className="mt-3">
              <Alert tone="danger">{rangeError}</Alert>
            </div>
          ) : null}
        </CardBody>
      </Card>

      <div ref={statusRef} tabIndex={-1} className="focus:outline-none">
        {status ? <Alert tone="success">{status}</Alert> : null}
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {board.items && !board.loading
          ? `${board.items.length} request${board.items.length === 1 ? '' : 's'} shown.`
          : ''}
      </p>

      {!query ? (
        <Card>
          <EmptyState title="Choose a program">
            Pick a program and dates to see its cover requests.
          </EmptyState>
        </Card>
      ) : board.error ? (
        <ScheduleError error={board.error} onReload={board.reload} />
      ) : !board.items ? (
        <Spinner label="Loading cover requests" />
      ) : (
        <Card>
          <CardHeader
            title={`${board.items.length} request${board.items.length === 1 ? '' : 's'}${board.hasMore ? ' so far' : ''}`}
            description={`${programName ?? 'Program'} · ${formatLongDate(from)} to ${formatLongDate(to)} · ${counts.exploring} exploring · ${counts.uncovered} not fully covered · ${counts.pending} with unpublished changes`}
          />
          <CardBody>
            <ul className="mb-4 flex flex-wrap gap-x-3 gap-y-2 text-xs" aria-label="Legend">
              {(
                [
                  ['info', 'Exploring cover', 'holder still responsible'],
                  ['warning', 'Released', 'holder released (once published)'],
                  ['danger', 'Uncovered', 'released time nobody covers'],
                  ['warning', 'Partly covered', 'some time still uncovered'],
                  ['success', 'Covered', 'all released time covered'],
                  ['warning', '… once published', 'what an unpublished change will lead to'],
                  ['info', 'Proposed', 'a possible substitute'],
                  ['info', 'Draft — not confirmed', 'prepared, not published'],
                  ['success', 'Confirmed', 'published substitute'],
                  ['warning', 'Release pending', 'substitute still assigned until published'],
                ] as const
              ).map(([tone, label, help]) => (
                <li key={label}>
                  <StatusBadge tone={tone}>{label}</StatusBadge> {help}
                </li>
              ))}
            </ul>
            {board.items.length === 0 ? (
              <EmptyState title="No cover requests">
                Nothing matches. Requests are created from a duty in the calendar.
              </EmptyState>
            ) : (
              <ul className="space-y-3">
                {board.items.map((q) => (
                  <RequirementCard
                    key={q.id}
                    q={q}
                    programName={programName}
                    canManage={canManage}
                    act={(a) => {
                      setStatus('');
                      setAction(a);
                    }}
                  />
                ))}
              </ul>
            )}
            {board.hasMore ? (
              <div className="mt-4">
                <Button
                  variant="secondary"
                  loading={board.loading}
                  onClick={() => void board.more()}
                >
                  Load more
                </Button>
              </div>
            ) : null}
          </CardBody>
        </Card>
      )}

      <CoverageActionDialog
        action={action}
        onClose={() => setAction(null)}
        onReload={() => {
          setAction(null);
          board.reload();
        }}
        onDone={(message) => {
          setAction(null);
          setStatus(message);
          board.reload();
          requestAnimationFrame(() => statusRef.current?.focus());
        }}
      />
    </div>
  );
}
