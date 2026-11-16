'use client';

import {
  type Assignment,
  type MoveFutureDutiesPreview,
  moveFutureDutiesPreviewSchema,
  moveFutureDutiesResponseSchema,
  SCHEDULE_ROUTES,
} from '@iok/contracts';
import { useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest, ApiError } from '@/lib/api-client';
import { useIdempotentOperation } from '@/lib/idempotency';
import { todayInToronto } from '@/lib/format';
import { formatLongDate, isDate, recurrenceText, timeRange } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { BLOCKER_LABEL, HELD_REASON_LABEL } from '@/lib/move-duties';
import { fieldErrorsOf, queryString } from '@/lib/workforce';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Batch 3.7, revised in Batch 3.8C (Owner decision D-2): moving future duties (S16, e.g. after a
 * position change) in two steps. **Choose** the destination and first day; **review** the
 * server's preview (`GET …/move-future-duties/preview`: the move itself, computed and rolled
 * back) of the duties, the recurring templates and their DRAFT successors, what stays a draft and
 * why, what cannot be moved, and who will not see the notice; then **confirm**. The move sends
 * the preview's token; if anything changed since (`409 MOVE_PREVIEW_STALE`), nothing is changed
 * and the manager reviews again. Validation and authorization are the API's.
 */
export function MoveDutiesDialog({
  from,
  targets,
  onClose,
  onDone,
  onReload,
}: {
  from: Assignment;
  /** The Person's other active assignments (the API decides which are allowed). */
  targets: readonly Assignment[];
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409 the dialog cannot resolve: close and reload the person (UX review #2). */
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run, setError } = useAction();
  const operation = useIdempotentOperation();
  const [to, setTo] = useState(targets[0]?.id ?? '');
  const [fromDate, setFromDate] = useState(todayInToronto());
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const [preview, setPreview] = useState<MoveFutureDutiesPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [local, setLocal] = useState<Record<string, string>>({});
  const reviewRef = useRef<HTMLHeadingElement>(null);
  const staleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (preview && !stale) reviewRef.current?.focus();
  }, [preview, stale]);

  function review() {
    const found: Record<string, string> = {};
    if (!to) found.toAssignmentId = 'Choose where the duties go.';
    if (!isDate(fromDate)) found.fromDate = 'Enter the first day to move.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    void run(async () => {
      const res = await apiRequest(
        `${SCHEDULE_ROUTES.moveFutureDutiesPreview(from.id)}${queryString({
          toAssignmentId: to,
          fromDate,
        })}`,
        { schema: moveFutureDutiesPreviewSchema },
      );
      operation.reset();
      setAck(false);
      setStale(false);
      setPreview(res.data);
    });
  }

  function confirm(p: MoveFutureDutiesPreview) {
    const found: Record<string, string> = {};
    if (!reason.trim()) found.reason = 'Give a reason.';
    if (p.acknowledgementsRequired.length > 0 && !ack) {
      found.ack = 'Acknowledge that some people will not see the notice.';
    }
    setLocal(found);
    if (Object.keys(found).length > 0 || !p.previewToken) return;
    // The token of exactly this preview; the API recomputes the move under its locks and
    // refuses any difference. It is never refreshed or resent automatically.
    const body = {
      version: p.version,
      toAssignmentId: p.toAssignmentId,
      fromDate: p.fromDate,
      previewToken: p.previewToken,
      reason: reason.trim(),
      ...(ack ? { acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS' as const] } : {}),
    };
    void run(async () => {
      try {
        const res = await apiRequest(SCHEDULE_ROUTES.moveFutureDuties(from.id), {
          method: 'POST',
          csrfToken,
          schema: moveFutureDutiesResponseSchema,
          body,
          idempotencyKey: operation.keyFor(body),
        });
        operation.reset();
        const n = res.data.moved.length;
        const t = res.data.templates.filter((x) => x.to !== null).length;
        onDone(
          [
            n === 0
              ? 'No future duties to move.'
              : `${plural(n, 'duty', 'duties')} moved${res.data.publicationId ? ' and published where allowed' : ''}.`,
            t > 0 ? `${plural(t, 'draft template')} created on the new assignment.` : '',
          ]
            .filter(Boolean)
            .join(' '),
        );
      } catch (e) {
        if (e instanceof ApiError && e.code === 'MOVE_PREVIEW_STALE') {
          setStale(true);
          setError(null);
          requestAnimationFrame(() => staleRef.current?.focus());
          return;
        }
        throw e;
      }
    });
  }

  const errors = { ...fieldErrorsOf(error, ['toAssignmentId', 'fromDate', 'reason']), ...local };
  const target = targets.find((a) => a.id === to);

  if (!preview) {
    return (
      <FormDialog
        open
        title="Move future duties"
        description={`From ${from.program.name} · ${from.position.title} to another of this person's assignments. You review the full effect before anything changes.`}
        submitLabel="Review the move"
        busy={busy}
        error={error}
        onClose={onClose}
        onSubmit={review}
        onReload={onReload}
        submitDisabled={targets.length === 0}
      >
        {targets.length === 0 ? (
          <Alert tone="info">This person has no other active assignment to move duties to.</Alert>
        ) : null}
        <Select
          label="Move to (required)"
          value={to}
          error={errors.toAssignmentId ?? null}
          onChange={(e) => setTo(e.target.value)}
          options={targets.map((a) => ({
            value: a.id,
            label: `${a.program.name} · ${a.position.title}`,
          }))}
        />
        <Field
          label="From this day (required)"
          type="date"
          value={fromDate}
          error={errors.fromDate ?? null}
          onChange={(e) => setFromDate(e.target.value)}
        />
      </FormDialog>
    );
  }

  const p = preview;
  const published = p.duties.filter((x) => x.outcome === 'PUBLISHED').length;
  const drafts = p.duties.length - published;
  const successors = p.templates.filter((t) => t.successor !== null).length;
  return (
    <FormDialog
      open
      size="lg"
      title="Move future duties"
      description={`${from.program.name} · ${from.position.title} → ${
        target ? `${target.program.name} · ${target.position.title}` : 'the new assignment'
      }, from ${formatLongDate(p.fromDate)}.`}
      submitLabel={
        p.canMove ? `Confirm: move ${plural(p.duties.length, 'duty', 'duties')}` : 'Cannot move'
      }
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => confirm(p)}
      onReload={onReload}
      submitDisabled={!p.canMove || stale}
    >
      <div className="space-y-4">
        <h3 ref={reviewRef} tabIndex={-1} className="text-base font-semibold outline-none">
          Review the move
        </h3>
        {stale ? (
          <div ref={staleRef} tabIndex={-1} className="outline-none">
            <Alert tone="warning" title="The schedule changed since this review">
              Nothing was moved. Review the current effect, then confirm again.
              <div className="mt-2">
                <Button variant="secondary" onClick={review} disabled={busy}>
                  Review again
                </Button>
              </div>
            </Alert>
          </div>
        ) : null}
        {p.blockers.length > 0 ? (
          <Alert tone="danger" title="These duties cannot be moved, so nothing will be moved">
            <ul className="list-disc space-y-1 pl-5">
              {p.blockers.map((b) => (
                <li key={b.code}>
                  <span className="font-medium">
                    {BLOCKER_LABEL[b.code].title} ({b.occurrenceIds.length})
                  </span>
                  : {BLOCKER_LABEL[b.code].help}
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}

        <section aria-labelledby="move-duties-heading" className="space-y-2">
          <h4 id="move-duties-heading" className="text-sm font-semibold">
            Duties ({p.duties.length}): {published} published at once, {drafts} as drafts
          </h4>
          {p.duties.length === 0 ? (
            <p className="text-sm text-ink-muted">No unstarted duties from this day on.</p>
          ) : (
            <div className="max-h-60 overflow-auto rounded-control border border-line">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Duties that move, and what each becomes</caption>
                <thead className="bg-surface-muted text-xs text-ink-muted">
                  <tr>
                    <th scope="col" className="px-3 py-2">
                      Date
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Time
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Becomes
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {p.duties.map((x) => (
                    <tr key={x.occurrenceId} className="border-t border-line">
                      <td className="px-3 py-2">
                        {formatLongDate(x.localDate)}
                        {x.label ? <span className="block text-ink-muted">{x.label}</span> : null}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {timeRange(x.localStartTime, x.localEndTime, x.endDayOffset)}
                      </td>
                      <td className="px-3 py-2">
                        {x.outcome === 'PUBLISHED' ? 'Published' : 'Draft'}
                        {x.heldReasons.length > 0 ? (
                          <span className="block text-ink-muted">
                            {x.heldReasons.map((r) => HELD_REASON_LABEL[r]).join('; ')}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {p.notMoved.length > 0 ? (
            <p className="text-sm">
              {plural(p.notMoved.length, 'duty', 'duties')} on or after this day{' '}
              {p.notMoved.length === 1 ? 'has' : 'have'} already started and{' '}
              {p.notMoved.length === 1 ? 'stays' : 'stay'} on the current assignment.
            </p>
          ) : null}
        </section>

        <section aria-labelledby="move-templates-heading" className="space-y-2">
          <h4 id="move-templates-heading" className="text-sm font-semibold">
            Recurring templates ({p.templates.length})
          </h4>
          {p.templates.length === 0 ? (
            <p className="text-sm text-ink-muted">No recurring template continues past this day.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {p.templates.map((t) => (
                <li key={t.templateId} className="rounded-control border border-line px-3 py-2">
                  <p className="font-medium">
                    {t.label ?? 'Untitled template'} · {recurrenceText(t.weekdays, t.intervalWeeks)}{' '}
                    · {timeRange(t.localStartTime, t.localEndTime, t.endDayOffset)}
                  </p>
                  <p>
                    {t.action === 'END'
                      ? `Ends on ${formatLongDate(t.endDate ?? p.templateCutoff)} on the current assignment.`
                      : 'Is cancelled on the current assignment (it had not started).'}
                  </p>
                  <p>
                    {t.successor
                      ? `A draft copy starts ${formatLongDate(t.successor.startDate)}${
                          t.successor.endDate
                            ? ` and ends ${formatLongDate(t.successor.endDate)}`
                            : ''
                        } on the new assignment. It is not activated: nothing is scheduled from it until someone activates it.${
                          t.successor.workLocationCarried
                            ? ''
                            : ' Its work location is not copied (another program, or none set).'
                        }`
                      : 'No draft copy: every remaining date already exists as a duty, and moves above.'}
                  </p>
                  {t.notCarried.map((n) => (
                    <p key={`${n.reason}${n.from}`} className="text-warning-700">
                      Not carried over: {formatLongDate(n.from)}
                      {n.to ? ` to ${formatLongDate(n.to)}` : ' onwards'} (
                      {n.reason === 'AFTER_DESTINATION_END'
                        ? 'after the new assignment ends'
                        : 'before the new assignment starts'}
                      ).
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          )}
          {successors > 0 ? (
            <p className="text-xs text-ink-muted">
              Dates already created as duties move as duties, so activating a draft copy later
              cannot create them twice.
            </p>
          ) : null}
        </section>

        {p.eligibility.length > 0 ? (
          <Alert
            tone={p.eligibilityEnforcement === 'ACTIVE' ? 'warning' : 'info'}
            title={`Eligibility on the new assignment (${
              p.eligibilityEnforcement === 'ACTIVE' ? 'enforced' : 'not enforced yet'
            })`}
          >
            <ul className="list-disc pl-5">
              {p.eligibility.map((f) => (
                <li key={`${f.occurrenceId}${f.requirementId}`}>
                  {f.qualificationTypeName}:{' '}
                  {f.outcome === 'EXPIRING_SOON' ? 'expiring soon' : 'not met'} (
                  {f.enforcement.toLowerCase()})
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}

        {p.canMove ? (
          <>
            <TextArea
              label="Reason (required)"
              value={reason}
              maxLength={500}
              error={errors.reason ?? null}
              onChange={(e) => setReason(e.target.value)}
            />
            {p.acknowledgementsRequired.length > 0 ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={ack}
                  onChange={(e) => setAck(e.target.checked)}
                />
                <span>
                  <span className="font-medium">Some people will not see the in-app notice</span>
                  <span className="block text-ink-muted">
                    {p.undeliverable.people.length > 0
                      ? `${p.undeliverable.people.map((x) => x.displayName).join(', ')}. `
                      : ''}
                    Tell them another way.
                  </span>
                  {errors.ack ? <span className="block text-danger-700">{errors.ack}</span> : null}
                </span>
              </label>
            ) : null}
          </>
        ) : null}
        <Button
          variant="secondary"
          onClick={() => {
            setPreview(null);
            setStale(false);
            setLocal({});
          }}
          disabled={busy}
        >
          Change destination or day
        </Button>
      </div>
    </FormDialog>
  );
}
