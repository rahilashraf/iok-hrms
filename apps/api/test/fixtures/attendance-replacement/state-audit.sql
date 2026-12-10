-- Independent state check run after every database invariant case (test databases only). Returns
-- NULL when the evidence is consistent: every live session and break matches the effective instant
-- of its live evidence (H1); no OPEN exception on a VOID session; every OPEN MISSING_CLOCK_IN is on
-- an orphan clock-out; all live break evidence belongs to a live session's break; an accepted
-- missing clock-out leaves no OPEN MISSING_CLOCK_OUT; and the T2, T4 and T5 rows of
-- attendance_invariant_violations are empty. Otherwise a list of the violations.
SELECT string_agg(v, '; ') FROM (
 SELECT 'H1 start '||right(t.id::text,3) v FROM timed_sessions t WHERE t.status<>'VOID' AND ((attendance_event_effective(t.start_event_id)).voided OR (attendance_event_effective(t.start_event_id)).effective_at<>t.start_at)
 UNION ALL SELECT 'H1 end '||right(t.id::text,3) FROM timed_sessions t WHERE t.status<>'VOID' AND t.end_event_id IS NOT NULL AND ((attendance_event_effective(t.end_event_id)).voided OR (attendance_event_effective(t.end_event_id)).effective_at<>t.end_at)
 UNION ALL SELECT 'H1 brk '||right(b.id::text,3) FROM session_breaks b JOIN timed_sessions t ON t.id=b.session_id WHERE t.status<>'VOID' AND ((attendance_event_effective(b.start_event_id)).voided OR (attendance_event_effective(b.start_event_id)).effective_at<>b.start_at OR (b.end_event_id IS NOT NULL AND ((attendance_event_effective(b.end_event_id)).voided OR (attendance_event_effective(b.end_event_id)).effective_at<>b.end_at)))
 UNION ALL SELECT 'OPENexc-on-VOID '||x.type FROM attendance_exceptions x JOIN timed_sessions t ON t.id=x.session_id WHERE x.status='OPEN' AND t.status='VOID'
 UNION ALL SELECT 'OPEN-MCI-not-orphan '||right(x.event_id::text,3) FROM attendance_exceptions x WHERE x.status='OPEN' AND x.type='MISSING_CLOCK_IN' AND NOT attendance_missing_clock_in_applies(x.event_id)
 UNION ALL SELECT 'live-break-evidence-outside-live-session '||right(ev.id::text,3) FROM attendance_events ev WHERE ev.type IN ('BREAK_START','BREAK_END') AND ev.supersedes_event_id IS NULL AND NOT (attendance_event_effective(ev.id)).voided
     AND NOT EXISTS (SELECT 1 FROM session_breaks b JOIN timed_sessions t ON t.id=b.session_id WHERE t.status<>'VOID' AND ev.id IN (b.start_event_id, b.end_event_id))
 UNION ALL SELECT 'OPEN-MCO-on-CLOSED-by-request '||right(x.id::text,3) FROM attendance_exceptions x JOIN timed_sessions t ON t.id=x.session_id JOIN attendance_correction_requests q ON q.result_event_id=t.end_event_id WHERE x.type='MISSING_CLOCK_OUT' AND x.status='OPEN' AND q.status='ACCEPTED'
 UNION ALL SELECT 'view '||invariant||':'||detail FROM attendance_invariant_violations WHERE invariant IN ('T2','T4','T5')) z
;
