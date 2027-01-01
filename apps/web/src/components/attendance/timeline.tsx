'use client';

import type { AttendanceDayView } from '@iok/contracts';
import type { ReactNode } from 'react';
import { formatTime } from '@/lib/format';
import {
  hourTicks,
  placeInterval,
  PRESENCE_FLAG_REASON,
  SESSION_STATUS,
  timelineRange,
} from '@/lib/attendance';
import { cx } from '@/lib/cx';

/** One expected (published) duty interval, already narrowed to what this page may show. */
export interface ExpectedItem {
  readonly key: string;
  readonly assignmentId: string | null;
  readonly startAt: string;
  readonly endAt: string;
  readonly label: string;
}

const ms = (iso: string) => new Date(iso).getTime();

/**
 * AttendanceTimeline (FRONTEND-AND-UX §2.3, §5): three lanes — published expected duties,
 * physical sessions with breaks, and presence confirmations — for one Person-day. The graphic is
 * a visual aid (hidden from assistive technology and from narrow screens); the same content is
 * always shown as text lists, stacked on phones (320 px included) and in columns on wide screens.
 * It shows exactly the intervals the API returned (clipped for CLIPPED readers); an open
 * session is drawn up to `nowMs` and labelled as open, never closed by the client.
 */
export function AttendanceTimeline({
  sessions,
  presence,
  coverage = [],
  expected,
  expectedAvailable,
  nowMs,
}: {
  sessions: AttendanceDayView['sessions'];
  presence: AttendanceDayView['presence'];
  /** Imam PRESENCE exception: duties covered by a timed session (computed by the API). */
  coverage?: AttendanceDayView['presenceCoverage'];
  expected: readonly ExpectedItem[];
  /** False: expected duties could not be loaded for this reader (shown as such, not as none). */
  expectedAvailable: boolean;
  nowMs: number;
}) {
  const sessionEnd = (s: AttendanceDayView['sessions'][number]) =>
    s.endAt ? ms(s.endAt) : Math.max(ms(s.startAt), nowMs);
  const range = timelineRange([
    ...expected.map((e) => ({ startMs: ms(e.startAt), endMs: ms(e.endAt) })),
    ...sessions.map((s) => ({ startMs: ms(s.startAt), endMs: sessionEnd(s) })),
    ...presence.map((p) => ({ startMs: ms(p.confirmedAt), endMs: ms(p.confirmedAt) })),
  ]);
  const sortedExpected = [...expected].sort((a, b) => a.startAt.localeCompare(b.startAt));
  const sortedSessions = [...sessions].sort((a, b) => a.startAt.localeCompare(b.startAt));
  const sortedPresence = [...presence].sort((a, b) => a.confirmedAt.localeCompare(b.confirmedAt));
  const sortedCoverage = [...coverage].sort((a, b) =>
    a.scheduledStartAt.localeCompare(b.scheduledStartAt),
  );

  return (
    <div className="space-y-4">
      {range ? (
        <div aria-hidden="true" className="hidden md:block" data-testid="timeline-graphic">
          <div className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2 text-xs">
            <span />
            <div className="relative mx-6 h-4 text-ink-subtle">
              {hourTicks(range).map((t) => (
                <span
                  key={t}
                  className="absolute -translate-x-1/2 whitespace-nowrap"
                  style={{ left: `${placeInterval(range, t, t, 0).leftPct}%` }}
                >
                  {formatTime(new Date(t).toISOString())}
                </span>
              ))}
            </div>
            <span className="self-center font-medium text-ink-muted">Expected duties</span>
            <Lane>
              {sortedExpected.map((e) => {
                const p = placeInterval(range, ms(e.startAt), ms(e.endAt));
                return (
                  <span
                    key={e.key}
                    className="absolute inset-y-1 truncate rounded border border-info-700/40 bg-info-50 px-1 text-info-700"
                    style={{ left: `${p.leftPct}%`, width: `${p.widthPct}%` }}
                  >
                    {e.label}
                  </span>
                );
              })}
            </Lane>
            <span className="self-center font-medium text-ink-muted">Clocked time</span>
            <Lane>
              {sortedSessions.map((s) => {
                const p = placeInterval(range, ms(s.startAt), sessionEnd(s));
                return (
                  <span
                    key={`${s.startAt}-${s.status}`}
                    className={cx(
                      'absolute inset-y-1 rounded border',
                      s.status === 'CLOSED'
                        ? 'border-success-700/40 bg-success-50'
                        : 'border-dashed border-warning-700/60 bg-warning-50',
                    )}
                    style={{ left: `${p.leftPct}%`, width: `${p.widthPct}%` }}
                  />
                );
              })}
              {sortedSessions.flatMap((s) =>
                s.breaks.map((b) => {
                  const p = placeInterval(
                    range,
                    ms(b.startAt),
                    b.endAt ? ms(b.endAt) : Math.max(ms(b.startAt), nowMs),
                  );
                  return (
                    <span
                      key={`${s.startAt}-${b.startAt}`}
                      className="absolute inset-y-2.5 rounded-sm bg-ink-subtle/50"
                      style={{ left: `${p.leftPct}%`, width: `${p.widthPct}%` }}
                    />
                  );
                }),
              )}
            </Lane>
            <span className="self-center font-medium text-ink-muted">Presence</span>
            <Lane>
              {sortedPresence.map((c) => {
                const p = placeInterval(range, ms(c.confirmedAt), ms(c.confirmedAt));
                return (
                  <span
                    key={`${c.confirmedAt}-${c.occurrenceId ?? 'none'}`}
                    className={cx(
                      'absolute inset-y-1 w-2 rounded-full',
                      c.status === 'CONFIRMED' ? 'bg-success-700' : 'bg-warning-700',
                    )}
                    style={{ left: `${p.leftPct}%` }}
                  />
                );
              })}
            </Lane>
          </div>
        </div>
      ) : null}

      {/* The text equivalent (times as text): stacked on small screens, three columns on wide ones. */}
      <div
        className="space-y-4 md:grid md:grid-cols-3 md:gap-4 md:space-y-0"
        data-testid="timeline-list"
      >
        <LaneList title="Expected duties">
          {!expectedAvailable ? (
            <li className="text-ink-muted">Expected duties are not available to you.</li>
          ) : sortedExpected.length === 0 ? (
            <li className="text-ink-muted">No published duties.</li>
          ) : (
            sortedExpected.map((e) => (
              <li key={e.key}>
                <span className="font-medium text-ink">
                  {formatTime(e.startAt)} to {formatTime(e.endAt)}
                </span>{' '}
                <span className="text-ink-muted [overflow-wrap:anywhere]">{e.label}</span>
              </li>
            ))
          )}
        </LaneList>
        <LaneList title="Clocked time">
          {sortedSessions.length === 0 ? (
            <li className="text-ink-muted">No clocked time recorded.</li>
          ) : (
            sortedSessions.map((s) => (
              <li key={`${s.startAt}-${s.status}`}>
                <span className="font-medium text-ink">
                  {formatTime(s.startAt)} to {s.endAt ? formatTime(s.endAt) : 'not clocked out'}
                </span>{' '}
                <span className="text-ink-muted">({SESSION_STATUS[s.status].label})</span>
                {s.breaks.length > 0 ? (
                  <ul className="mt-0.5 ml-4 list-disc text-ink-muted">
                    {s.breaks.map((b) => (
                      <li key={b.startAt}>
                        Break {formatTime(b.startAt)} to{' '}
                        {b.endAt ? formatTime(b.endAt) : 'not ended'}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))
          )}
        </LaneList>
        <LaneList title="Presence">
          {sortedPresence.length === 0 && sortedCoverage.length === 0 ? (
            <li className="text-ink-muted">No presence confirmations.</li>
          ) : null}
          {sortedPresence.map((c) => (
            <li key={`${c.confirmedAt}-${c.occurrenceId ?? 'none'}`}>
              <span className="font-medium text-ink">{formatTime(c.confirmedAt)}</span>{' '}
              <span className="text-ink-muted">
                {c.status === 'CONFIRMED'
                  ? 'Confirmed at kiosk'
                  : `Flagged${c.flagReason ? `: ${PRESENCE_FLAG_REASON[c.flagReason]}` : ''}`}
              </span>
            </li>
          ))}
          {sortedCoverage.map((c) => (
            <li key={`covered-${c.occurrenceId}`} data-testid="presence-coverage">
              <span className="font-medium text-ink">{formatTime(c.scheduledStartAt)}</span>{' '}
              <span className="text-ink-muted">
                Covered by timed session
                {c.session
                  ? ` (clocked in ${formatTime(c.session.startAt)}${
                      c.session.endAt ? `, out ${formatTime(c.session.endAt)}` : ''
                    })`
                  : ''}
                {c.provisional ? '. Provisional until the session is closed' : ''}
                {c.directlyConfirmed ? '. Also confirmed at kiosk, counted once' : ''}
              </span>
            </li>
          ))}
        </LaneList>
      </div>
    </div>
  );
}

function Lane({ children }: { children: ReactNode }) {
  return <div className="relative mx-6 h-8 rounded bg-canvas">{children}</div>;
}

function LaneList({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <ul className="mt-1 space-y-1 text-sm">{children}</ul>
    </section>
  );
}
