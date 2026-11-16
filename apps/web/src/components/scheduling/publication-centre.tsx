'use client';

import {
  awaitingResponseSchema,
  occurrenceRevisionsResponseSchema,
  type Publication,
  type PublicationItemView,
  type PublicationPreview,
  publicationListResponseSchema,
  publicationPreviewSchema,
  publicationSchema,
  SCHEDULE_MAX_RANGE_DAYS,
} from '@iok/contracts';
import { CheckCircle2, Send } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { ErrorWithReload, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import {
  addDays,
  daysBetween,
  formatLongDate,
  isDate,
  PROBLEM_LABEL,
  REASON_WARNINGS,
  seriesLabel,
  timeRange,
  WARNING_LABEL,
} from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { ScheduleError, useProgramOptions } from './schedule-ui';
import { type NameLookup, useAssignmentNames } from './use-assignment-names';

const SUBJECT_LABEL: Record<string, string> = {
  OCCURRENCE: 'Duty',
  SLOT: 'Timetable slot',
  COVERAGE_REQUIREMENT: 'Coverage request',
  COVERAGE: 'Coverage',
};

const FIELD_LABEL: Record<string, string> = {
  localDate: 'date',
  localStartTime: 'start',
  localEndTime: 'end',
  endDayOffset: 'overnight',
  workLocationId: 'location',
  label: 'label',
  status: 'status',
  startAt: 'start',
  endAt: 'end',
  holderMode: 'mode',
};

/**
 * What a publisher reviewed (security review M1): the pending items with their revisions, the
 * blocking problems and the warnings. Publishing re-reads the preview first and stops if this
 * changed, so changes added by someone else after the review are never published unseen.
 */
export function previewFingerprint(p: PublicationPreview): string {
  const items = [...p.added, ...p.changed, ...p.cancelled]
    .map((i) => `${i.subjectType}:${i.subjectId}:${i.revision}:${i.change}`)
    .sort();
  const blocking = p.blocking.map((b) => `${b.code}:${b.subjectId}`).sort();
  const warnings = p.warnings.map((w) => `${w.code}:${[...w.subjectIds].sort().join(',')}`).sort();
  return JSON.stringify({ items, blocking, warnings, self: p.selfInvolved.count });
}

/**
 * The Publication Centre (P36-7). The preview and every refusal come from the API: blocking
 * problems have no acknowledge control, each warning is acknowledged by its own code, and an
 * eligibility acknowledgement needs a reason. A duty is reported published only after the API
 * confirms the publication.
 */
export function PublicationCentre() {
  const { csrfToken } = useSession();
  const { programs } = useProgramOptions();
  const today = todayInToronto();
  const [programId, setProgramId] = useState('');
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(addDays(today, 27));
  const [query, setQuery] = useState<{ programId: string; from: string; to: string } | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const preview = useApiQuery(
    query ? `/schedules/publications/preview${queryString(query)}` : null,
    publicationPreviewSchema,
  );
  const history = useApiQuery(
    query ? `/schedules/publications${queryString({ programId: query.programId })}` : null,
    publicationListResponseSchema,
  );
  const awaiting = useApiQuery(
    '/schedules/publications/awaiting-other-publisher',
    awaitingResponseSchema,
  );
  const p = preview.data;
  const items = useMemo(() => (p ? [...p.added, ...p.changed, ...p.cancelled] : []), [p]);
  const names = useAssignmentNames(
    useMemo(() => items.flatMap((i) => (i.assignmentId ? [i.assignmentId] : [])), [items]),
    query?.programId ?? null,
  );
  const [result, setResult] = useState<Publication | null>(null);
  const [status, setStatus] = useState('');
  const resultRef = useRef<HTMLDivElement>(null);

  const load = () => {
    setResult(null);
    if (!programId) {
      setRangeError('Choose a program.');
      return;
    }
    if (!isDate(from) || !isDate(to) || to < from) {
      setRangeError('Enter a valid date range (the end must not be before the start).');
      return;
    }
    if (daysBetween(from, to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      setRangeError(`The range is at most ${SCHEDULE_MAX_RANGE_DAYS} days.`);
      return;
    }
    setRangeError(null);
    setQuery({ programId, from, to });
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Publication Centre"
        description="Review pending schedule changes for a program and publish them. Employees see only published schedules."
      />
      <Card>
        <CardBody className="space-y-3">
          <form
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              load();
            }}
            noValidate
          >
            <Select
              label="Program"
              required
              value={programId}
              onChange={(e) => setProgramId(e.target.value)}
              options={[
                { value: '', label: 'Choose a program' },
                ...programs.map((x) => ({ value: x.id, label: x.name })),
              ]}
            />
            <Field
              label="From"
              type="date"
              required
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <Field
              label="To"
              type="date"
              required
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <Button type="submit" loading={preview.loading}>
              Preview changes
            </Button>
          </form>
          {rangeError ? <Alert tone="danger">{rangeError}</Alert> : null}
        </CardBody>
      </Card>

      <p role="status" aria-live="polite" className="sr-only">
        {status}
      </p>
      {result ? (
        <div ref={resultRef} tabIndex={-1} className="focus:outline-none">
          <PublishedResult publication={result} />
        </div>
      ) : null}

      {preview.error ? (
        <ErrorWithReload error={preview.error} onReload={preview.reload} />
      ) : query && !p ? (
        <Spinner label="Preparing the preview" />
      ) : p && query ? (
        <PreviewPanel
          key={JSON.stringify(query) + String(preview.loadedAt)}
          preview={p}
          names={names}
          csrfToken={csrfToken}
          onPublished={(publication) => {
            setResult(publication);
            setStatus(
              `Published ${publication.itemCount} change${publication.itemCount === 1 ? '' : 's'}.`,
            );
            requestAnimationFrame(() => resultRef.current?.focus());
            preview.reload();
            history.reload();
            awaiting.reload();
          }}
          onStale={(message) => {
            setStatus(message);
            preview.reload();
          }}
        />
      ) : null}

      {awaiting.data && awaiting.data.items.length > 0 ? (
        <Card>
          <CardHeader
            title="Waiting for a different publisher"
            description="Changes prepared by the person they concern. You may publish them if they are not about you."
          />
          <ul className="divide-y divide-line">
            {awaiting.data.items.slice(0, 50).map((i) => (
              <li
                key={`${i.subjectType}-${i.subjectId}`}
                className="flex flex-wrap items-center gap-2 px-5 py-3 text-sm"
              >
                <span className="text-ink">
                  {formatLongDate(i.localDate)} · {timeRange(i.localStartTime, i.localEndTime, 0)}
                </span>
                {i.label ? <span className="text-ink-muted">{i.label}</span> : null}
                {i.startsWithin72h ? (
                  <StatusBadge tone="warning">Starts within 72 hours</StatusBadge>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {query ? (
        <Card>
          <CardHeader
            title="Publication history"
            description="Publications for this program (newest first)."
          />
          {history.error ? (
            <CardBody>
              <ErrorWithReload error={history.error} onReload={history.reload} />
            </CardBody>
          ) : !history.data ? (
            <CardBody>
              <Spinner label="Loading history" />
            </CardBody>
          ) : history.data.items.length === 0 ? (
            <EmptyState title="Nothing published yet">This program has no publications.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {history.data.items.slice(0, 25).map((h) => (
                <li key={h.id} className="px-5 py-3 text-sm">
                  <p className="font-medium text-ink">
                    {formatDateTime(h.publishedAt)} · {h.itemCount} change
                    {h.itemCount === 1 ? '' : 's'}
                  </p>
                  <p className="text-ink-muted">
                    {h.from && h.to
                      ? `${formatLongDate(h.from)} to ${formatLongDate(h.to)}`
                      : 'Workforce change'}
                    {h.kind === 'IMPACT_RESOLUTION' ? ' · from a workforce change' : ''}
                    {h.kind === 'DISCARD' ? ' · discarded change' : ''}
                    {h.warningsAcknowledged.length > 0
                      ? ` · acknowledged: ${h.warningsAcknowledged
                          .map((w) => WARNING_LABEL[w as keyof typeof WARNING_LABEL]?.title ?? w)
                          .join('; ')}`
                      : ''}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
    </div>
  );
}

function PublishedResult({ publication }: { publication: Publication }) {
  return (
    <Alert tone="success" title="Published">
      <p>
        {publication.itemCount} change{publication.itemCount === 1 ? ' was' : 's were'} published at{' '}
        {formatDateTime(publication.publishedAt)}. Employees now see them.
        {publication.remainingPending > 0
          ? ` ${publication.remainingPending} change${publication.remainingPending === 1 ? ' is' : 's are'} still pending in this range.`
          : ''}
      </p>
      {publication.undeliverable.count > 0 ? (
        <p className="mt-1">
          {publication.undeliverable.count} person{publication.undeliverable.count === 1 ? '' : 's'}{' '}
          cannot see the in-app notice; tell them another way.
        </p>
      ) : null}
    </Alert>
  );
}

function itemPerson(i: PublicationItemView, names: NameLookup): string {
  if (!i.assignmentId) return i.seriesKey ? seriesLabel(i.seriesKey) : '';
  const n = names(i.assignmentId);
  return n === undefined ? 'Loading…' : (n?.personName ?? 'Name not available');
}

/** The published values of a changed duty, loaded on request (revision history). */
function PublishedValues({ item }: { item: PublicationItemView }) {
  const revisions = useApiQuery(
    `/schedules/occurrences/${item.subjectId}/revisions`,
    occurrenceRevisionsResponseSchema,
  );
  const published = revisions.data?.items.find((r) => r.revision === item.publishedRevision);
  if (revisions.error)
    return <p className="text-xs text-danger-700">The published values could not be loaded.</p>;
  if (!published) return <Spinner label="Loading published values" />;
  return (
    <p className="text-xs text-ink-muted">
      Published now: {formatLongDate(published.localDate)} ·{' '}
      {timeRange(published.localStartTime, published.localEndTime, published.endDayOffset)}
      {published.label ? ` · ${published.label}` : ''}
      {published.status === 'CANCELLED' ? ' · cancelled' : ''}
    </p>
  );
}

function ItemList({
  title,
  items,
  names,
  marks,
  programId,
}: {
  title: string;
  items: readonly PublicationItemView[];
  names: NameLookup;
  marks: ReadonlyMap<string, { blocked: string[]; warned: string[] }>;
  programId: string;
}) {
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  if (items.length === 0) return null;
  return (
    <section aria-labelledby={`pub-${title}`} className="space-y-2">
      <h3 id={`pub-${title}`} className="text-sm font-semibold text-ink">
        {title} ({items.length})
      </h3>
      <ul className="divide-y divide-line rounded-control border border-line">
        {items.slice(0, 200).map((i) => {
          const key = `${i.subjectType}-${i.subjectId}`;
          return (
            <li key={key} className="space-y-1 px-3 py-2 text-sm">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium text-ink">
                  {formatLongDate(i.localDate)} · {timeRange(i.localStartTime, i.localEndTime, 0)}
                </span>
                <span className="text-ink-muted">
                  {SUBJECT_LABEL[i.subjectType] ?? i.subjectType}
                </span>
                {i.label ? <span className="text-ink-muted">· {i.label}</span> : null}
                <span className="text-ink-muted">· {itemPerson(i, names)}</span>
                {i.started ? <StatusBadge tone="warning">Started</StatusBadge> : null}
                {i.selfPrepared ? <StatusBadge tone="warning">Self-prepared</StatusBadge> : null}
                {[...new Set(marks.get(i.subjectId)?.blocked ?? [])].map((t) => (
                  <StatusBadge key={`b-${t}`} tone="danger" wrap>
                    Blocked: {t}
                  </StatusBadge>
                ))}
                {[...new Set(marks.get(i.subjectId)?.warned ?? [])].map((t) => (
                  <StatusBadge key={`w-${t}`} tone="warning" wrap>
                    Warning: {t}
                  </StatusBadge>
                ))}
                {i.subjectType === 'OCCURRENCE' ? (
                  <Link
                    href={`/scheduling/calendar?view=day&date=${i.localDate}&program=${programId}`}
                    className="inline-flex min-h-6 items-center text-xs font-medium text-brand-700 hover:underline"
                  >
                    Open in calendar
                    <span className="sr-only"> ({formatLongDate(i.localDate)})</span>
                  </Link>
                ) : null}
              </p>
              {i.change === 'CHANGED' && i.changedFields.length > 0 ? (
                <p className="text-xs text-ink-muted">
                  Changed: {i.changedFields.map((f) => FIELD_LABEL[f] ?? f).join(', ')}
                </p>
              ) : null}
              {i.change === 'CHANGED' &&
              i.subjectType === 'OCCURRENCE' &&
              i.publishedRevision !== null ? (
                shown.has(key) ? (
                  <PublishedValues item={i} />
                ) : (
                  <button
                    type="button"
                    className="min-h-6 text-xs font-medium text-brand-700 hover:underline"
                    onClick={() => setShown(new Set([...shown, key]))}
                  >
                    Show the published values
                  </button>
                )
              ) : null}
            </li>
          );
        })}
      </ul>
      {items.length > 200 ? <p className="text-xs text-ink-muted">Showing the first 200.</p> : null}
    </section>
  );
}

function PreviewPanel({
  preview: p,
  names,
  csrfToken,
  onPublished,
  onStale,
}: {
  preview: PublicationPreview;
  names: NameLookup;
  csrfToken: string;
  onPublished: (publication: Publication) => void;
  onStale: (message: string) => void;
}) {
  const action = useAction();
  const operation = useIdempotentOperation();
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(new Set());
  const [reason, setReason] = useState('');
  const [excludeMine, setExcludeMine] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Security review L2: once published, this preview is spent (no second click). */
  const [done, setDone] = useState(false);
  const [changedSince, setChangedSince] = useState(false);
  const total = p.added.length + p.changed.length + p.cancelled.length;
  const reviewed = useMemo(() => previewFingerprint(p), [p]);
  // UX review M2: which rows a block or warning concerns.
  const marks = useMemo(() => {
    const map = new Map<string, { blocked: string[]; warned: string[] }>();
    const at = (id: string) => {
      const m = map.get(id) ?? { blocked: [], warned: [] };
      map.set(id, m);
      return m;
    };
    for (const b of p.blocking) at(b.subjectId).blocked.push(PROBLEM_LABEL[b.code].title);
    for (const w of p.warnings)
      for (const id of w.subjectIds) at(id).warned.push(WARNING_LABEL[w.code].title);
    return map;
  }, [p]);
  const selfCount = excludeMine ? p.selfInvolved.count : 0;
  const publishCount = Math.max(0, total - selfCount);
  const otherBlocks = p.blocking.filter((b) => b.code !== 'SELF_INVOLVED');
  const selfBlocks = p.blocking.filter((b) => b.code === 'SELF_INVOLVED');
  const needsReason = [...acknowledged].some((c) => REASON_WARNINGS.has(c));
  const allAcknowledged = p.warnings.every((w) => acknowledged.has(w.code));
  const canPublish =
    !done &&
    publishCount > 0 &&
    otherBlocks.length === 0 &&
    (selfBlocks.length === 0 || excludeMine) &&
    allAcknowledged;

  const publish = () => {
    if (needsReason && reason.trim() === '') {
      setError('Give a reason for acknowledging the eligibility or position warnings.');
      return;
    }
    setError(null);
    const body = {
      programId: p.programId,
      from: p.from,
      to: p.to,
      ...(acknowledged.size > 0 ? { acknowledgeWarnings: [...acknowledged].sort() } : {}),
      ...(needsReason ? { eligibilityAcknowledgementReason: reason.trim() } : {}),
      ...(excludeMine ? { excludeSelfInvolved: true } : {}),
    };
    void action.run(async () => {
      // Security review M1 (UI mitigation): re-read the preview and publish only if it is
      // still exactly what was reviewed. A backend preview token is the complete fix (owner
      // decision, BATCH-3.6-NOTES §3 G7).
      const fresh = await apiRequest(
        `/schedules/publications/preview${queryString({ programId: p.programId, from: p.from, to: p.to })}`,
        { schema: publicationPreviewSchema },
      );
      if (previewFingerprint(fresh.data) !== reviewed) {
        setChangedSince(true);
        return;
      }
      const res = await apiRequest('/schedules/publications', {
        method: 'POST',
        body,
        csrfToken,
        schema: publicationSchema,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      setDone(true);
      onPublished(res.data);
    });
  };

  if (total === 0 && p.blocking.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<CheckCircle2 aria-hidden className="size-8" />}
          title="Nothing to publish"
        >
          There are no pending changes you may publish for this program and range.
        </EmptyState>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader
        title={`${total} pending change${total === 1 ? '' : 's'}`}
        description={`${formatLongDate(p.from)} to ${formatLongDate(p.to)} · eligibility enforcement ${
          p.eligibilityEnforcement === 'ACTIVE' ? 'active' : 'not active yet'
        }`}
      />
      <CardBody className="space-y-5">
        {action.error ? (
          <div className="space-y-2">
            <ScheduleError error={action.error} />
            {action.error.code === 'WARNINGS_UNACKNOWLEDGED' ||
            action.error.code === 'PUBLICATION_BLOCKED' ? (
              <Button variant="secondary" onClick={() => onStale('Preview refreshed.')}>
                Refresh the preview
              </Button>
            ) : null}
          </div>
        ) : null}

        {otherBlocks.length > 0 ? (
          <Alert tone="danger" title="Publishing is blocked">
            <p>Resolve these problems first. They cannot be acknowledged or overridden.</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {[...new Set(otherBlocks.map((b) => b.code))].map((code) => (
                <li key={code}>
                  <span className="font-medium">{PROBLEM_LABEL[code].title}</span> (
                  {otherBlocks.filter((b) => b.code === code).length}): {PROBLEM_LABEL[code].help}
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}

        {selfBlocks.length > 0 ? (
          <Alert tone="warning" title="Some changes involve you">
            <p>
              {p.selfInvolved.count} change{p.selfInvolved.count === 1 ? '' : 's'} concern your own
              schedule. Another authorized publisher must publish{' '}
              {p.selfInvolved.count === 1 ? 'it' : 'them'}.
              {p.selfInvolved.otherPublisherAvailable
                ? ''
                : ' Nobody else can publish them at the moment: ask an administrator.'}
            </p>
            <label className="mt-2 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-4"
                checked={excludeMine}
                onChange={(e) => setExcludeMine(e.target.checked)}
              />
              Publish everything except the changes involving me
            </label>
          </Alert>
        ) : null}

        {p.warnings.length > 0 ? (
          <fieldset className="space-y-3 rounded-control border border-warning-700/30 bg-warning-50 p-4">
            <legend className="px-1 text-sm font-semibold text-warning-700">
              Warnings to acknowledge
            </legend>
            {p.warnings.map((w) => (
              <label key={w.code} className="flex items-start gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={acknowledged.has(w.code)}
                  onChange={(e) => {
                    const next = new Set(acknowledged);
                    if (e.target.checked) next.add(w.code);
                    else next.delete(w.code);
                    setAcknowledged(next);
                  }}
                />
                <span>
                  <span className="font-medium">{WARNING_LABEL[w.code].title}</span> (
                  {w.subjectIds.length}): {WARNING_LABEL[w.code].help}
                  {w.code === 'UNDELIVERABLE_RECIPIENTS' && p.undeliverable.people.length > 0 ? (
                    <span className="mt-1 block text-ink-muted">
                      {p.undeliverable.people
                        .map((x) =>
                          x.reason
                            ? `${x.displayName} (${x.reason === 'NO_ACCOUNT' ? 'no account' : 'account unavailable'})`
                            : x.displayName,
                        )
                        .join(', ')}
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
            {needsReason ? (
              <TextArea
                label="Reason for acknowledging"
                hint="Recorded with the publication."
                required
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                error={error}
              />
            ) : null}
          </fieldset>
        ) : null}

        {p.eligibility.length > 0 ? (
          <section aria-labelledby="pub-eligibility" className="space-y-1">
            <h3 id="pub-eligibility" className="text-sm font-semibold text-ink">
              Eligibility
            </h3>
            <ul className="list-disc space-y-1 pl-5 text-sm text-ink-muted">
              {p.eligibility.slice(0, 50).map((f, index) => (
                <li key={`${f.requirementId}-${f.occurrenceId ?? f.assignmentId}-${index}`}>
                  {f.qualificationTypeName}: {f.outcome === 'UNMET' ? 'not met' : 'expiring soon'} (
                  {f.enforcement === 'BLOCKING'
                    ? 'blocking'
                    : f.enforcement === 'ADVISORY'
                      ? 'advisory'
                      : 'not classified'}
                  )
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <ItemList
          title="Added"
          items={p.added}
          names={names}
          marks={marks}
          programId={p.programId}
        />
        <ItemList
          title="Changed"
          items={p.changed}
          names={names}
          marks={marks}
          programId={p.programId}
        />
        <ItemList
          title="Cancelled"
          items={p.cancelled}
          names={names}
          marks={marks}
          programId={p.programId}
        />

        {changedSince ? (
          <Alert tone="warning" title="The pending changes changed since you reviewed them">
            <p>
              Nothing was published. Someone changed the schedule in this range. Review the updated
              list.
            </p>
            <Button
              variant="secondary"
              className="mt-2"
              onClick={() => onStale('Preview refreshed.')}
            >
              Review the updated changes
            </Button>
          </Alert>
        ) : null}

        <div className="flex flex-col gap-2 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p id={`publish-help-${p.programId}`} className="text-sm text-ink-muted">
            {done
              ? 'Published. The preview is refreshing.'
              : otherBlocks.length > 0
                ? 'Publishing is blocked until the problems above are resolved.'
                : !allAcknowledged
                  ? 'Acknowledge each warning to publish.'
                  : 'The preview is checked again just before publishing; all these changes publish together.'}
          </p>
          <Button
            icon={<Send aria-hidden className="size-4" />}
            disabled={!canPublish || changedSince}
            loading={action.busy}
            onClick={publish}
            aria-describedby={`publish-help-${p.programId}`}
          >
            Publish {publishCount} change{publishCount === 1 ? '' : 's'}
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}
