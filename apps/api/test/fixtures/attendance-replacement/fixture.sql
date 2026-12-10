-- Batch 4.6-min B database invariant fixture (test databases only; never a migration).
-- Synthetic data: one Person (…b1), an administrator account (…a1) and the Person's linked account
-- (…a2), one TIMED policy revision, and attendance evidence on 2026-12-01 to 2026-12-05:
--   S1 09:00-12:00 with a closed break 10:00-10:30 and an OPEN LONG_SESSION; S2 13:00-17:00;
--   S3 09:00-13:00 with a break auto-closed by its clock-out and an OPEN MISSING_CLOCK_OUT;
--   fixture-d3.sql adds S6 UNRESOLVED from 09:00 on 2026-12-03 with an OPEN MISSING_CLOCK_OUT
--   (x30) and an orphan CLOCK_OUT at 00:20 on 2026-12-05 with its MISSING_CLOCK_IN (x40); the
--   design-review attack replay runs without it (its setups build their own sessions on 2026-12-03).
-- Ids are fixed (e(n) events, s(n) sessions, b(n) breaks, x(n) exceptions, q(n) requests). The
-- helper functions write rows exactly as the API's transactions would (the guards still apply);
-- fl() sets the reconstruction flag for the current transaction. Loaded with
-- session_replication_role only for the base rows that precede the guards' own invariants.
-- The base rows load in one transaction (each session's commit-time checks see it complete).
BEGIN;
SET session_replication_role = replica;
INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
  VALUES ('00000000-0000-4000-8000-0000000000a1', 'rev.admin@example.test', 'Synthetic', 'ACTIVE', 'NONE', now());
INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
  VALUES ('00000000-0000-4000-8000-0000000000b1', 'Synthetic', 'Worker', 'synthetic|worker', 'KNOWN_ADULT', now());
INSERT INTO attendance_policies (id, name, created_by_id) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'Rev org', '00000000-0000-4000-8000-0000000000a1');
INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id) VALUES
  ('00000000-0000-4000-8000-0000000000c2', '00000000-0000-4000-8000-0000000000c1', 1, '2026-01-01', 'TIMED', '{}', 'rev',
   '00000000-0000-4000-8000-0000000000a1');
SET session_replication_role = origin;
CREATE FUNCTION e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid $f$;
CREATE FUNCTION s(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('00000000-0000-4000-9000-'||lpad(n::text,12,'0'))::uuid $f$;
CREATE FUNCTION b(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('00000000-0000-4000-a000-'||lpad(n::text,12,'0'))::uuid $f$;
CREATE FUNCTION pe(p_id int, p_type text, p_at timestamptz, p_sup int DEFAULT NULL, p_corr timestamptz DEFAULT NULL,
                   p_scope text DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date, actor_user_id,
    reason, supersedes_event_id, corrected_occurred_at, void_scope)
  VALUES (e(p_id), '00000000-0000-4000-8000-0000000000b1', p_type::attendance_event_type, 'MANUAL',
    least(p_at, now()), now(), attendance_local_date(least(p_at, now())), '00000000-0000-4000-8000-0000000000a1',
    'Synthetic review', e(p_sup), p_corr, p_scope::attendance_void_scope);
$f$;
CREATE FUNCTION ps(p_id int, p_start int, p_at timestamptz) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, horizon_at, session_rules_revision_id,
    max_session_minutes, updated_at)
  VALUES (s(p_id), '00000000-0000-4000-8000-0000000000b1', attendance_local_date(p_at), e(p_start), p_at,
    p_at + interval '960 minutes', '00000000-0000-4000-8000-0000000000c2', 960, now());
$f$;
CREATE FUNCTION pclose(p_s int, p_e int, p_at timestamptz) RETURNS void LANGUAGE sql AS $f$
  UPDATE timed_sessions SET status='CLOSED', end_at=p_at, end_event_id=e(p_e) WHERE id=s(p_s); $f$;
CREATE FUNCTION pbrk(p_b int, p_s int, p_e int, p_at timestamptz) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO session_breaks (id, session_id, person_id, start_event_id, start_at, updated_at)
  VALUES (b(p_b), s(p_s), '00000000-0000-4000-8000-0000000000b1', e(p_e), p_at, now()); $f$;
CREATE FUNCTION pbend(p_b int, p_e int, p_at timestamptz, p_auto boolean DEFAULT false) RETURNS void LANGUAGE sql AS $f$
  UPDATE session_breaks SET end_at=p_at, end_event_id=e(p_e), auto_closed=p_auto WHERE id=b(p_b); $f$;
-- flag
CREATE FUNCTION fl() RETURNS void LANGUAGE sql AS $f$ SELECT set_config('iok.attendance_reconstruction', pg_current_xact_id()::text, true); $f$;
-- void helper
CREATE FUNCTION pvoid(p_s int, p_cause int, p_reason text DEFAULT 'EVIDENCE_CORRECTED') RETURNS void LANGUAGE sql AS $f$
  UPDATE timed_sessions SET status='VOID', void_reason=p_reason, voided_by_event_id=e(p_cause), voided_at=now() WHERE id=s(p_s); $f$;
-- replacement helper: copy of old with given start/end and end event
CREATE FUNCTION prep(p_new int, p_old int, p_start timestamptz, p_end_ev int, p_end timestamptz) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, end_event_id, unresolved_event_id, start_at, end_at, horizon_at,
    session_rules_revision_id, max_session_minutes, long_session_minutes, policy_revision_ids, status, origin, replaces_session_id, updated_at)
  SELECT s(p_new), person_id, local_date, start_event_id, e(p_end_ev), CASE WHEN p_end_ev IS NULL THEN unresolved_event_id END,
    p_start, p_end, CASE WHEN p_end_ev IS NULL THEN horizon_at ELSE p_start + make_interval(mins=>max_session_minutes) END,
    session_rules_revision_id, max_session_minutes, long_session_minutes, policy_revision_ids,
    CASE WHEN p_end_ev IS NULL THEN 'UNRESOLVED' ELSE 'CLOSED' END::timed_session_status, 'RECONSTRUCTED', s(p_old), now()
  FROM timed_sessions WHERE id = s(p_old); $f$;
CREATE FUNCTION prb(p_b int, p_s int, p_se int, p_st timestamptz, p_ee int, p_et timestamptz, p_auto boolean DEFAULT false) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO session_breaks (id, session_id, person_id, start_event_id, end_event_id, start_at, end_at, auto_closed, updated_at)
  VALUES (b(p_b), s(p_s), '00000000-0000-4000-8000-0000000000b1', e(p_se), e(p_ee), p_st, p_et, p_auto, now()); $f$;

-- D1: S1 09-12 with break 10:00-10:30 ; S2 13-17
SELECT pe(1,'CLOCK_IN','2026-12-01 09:00-05'); SELECT ps(1,1,'2026-12-01 09:00-05');
SELECT pe(2,'BREAK_START','2026-12-01 10:00-05'); SELECT pbrk(1,1,2,'2026-12-01 10:00-05');
SELECT pe(3,'BREAK_END','2026-12-01 10:30-05'); SELECT pbend(1,3,'2026-12-01 10:30-05');
SELECT pe(4,'CLOCK_OUT','2026-12-01 12:00-05'); SELECT pclose(1,4,'2026-12-01 12:00-05');
SELECT pe(5,'CLOCK_IN','2026-12-01 13:00-05'); SELECT ps(2,5,'2026-12-01 13:00-05');
SELECT pe(6,'CLOCK_OUT','2026-12-01 17:00-05'); SELECT pclose(2,6,'2026-12-01 17:00-05');
-- D2: S3 09-13, break 12:00 auto-closed by clock-out 13:00
SELECT pe(7,'CLOCK_IN','2026-12-02 09:00-05'); SELECT ps(3,7,'2026-12-02 09:00-05');
SELECT pe(8,'BREAK_START','2026-12-02 12:00-05'); SELECT pbrk(3,3,8,'2026-12-02 12:00-05');
SELECT pe(9,'CLOCK_OUT','2026-12-02 13:00-05'); SELECT pbend(3,9,'2026-12-02 13:00-05',true); SELECT pclose(3,9,'2026-12-02 13:00-05');
-- exceptions on S1 (LONG_SESSION OPEN), S3 (BREAK_END_MISSING OPEN)
INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, session_id, dedupe_key, updated_at) VALUES
 ('00000000-0000-4000-b000-000000000001','00000000-0000-4000-8000-0000000000b1','2026-12-01','LONG_SESSION','REVIEW',s(1),'rev:long:1',now()),
 ('00000000-0000-4000-b000-000000000002','00000000-0000-4000-8000-0000000000b1','2026-12-02','MISSING_CLOCK_OUT','BLOCKS_APPROVAL',s(3),'rev:mco:3',now());

SET session_replication_role = replica;
INSERT INTO users (id, email, display_name, status, credential_state, person_id, updated_at)
  VALUES ('00000000-0000-4000-8000-0000000000a2', 'rev.worker@example.test', 'Synthetic linked', 'ACTIVE', 'NONE',
          '00000000-0000-4000-8000-0000000000b1', now());
SET session_replication_role = origin;
-- pe2: event recorded by another actor
CREATE FUNCTION pe2(p_id int, p_type text, p_at timestamptz, p_actor uuid, p_sup int DEFAULT NULL, p_corr timestamptz DEFAULT NULL,
                    p_scope text DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date, actor_user_id,
    reason, supersedes_event_id, corrected_occurred_at, void_scope)
  VALUES (e(p_id), '00000000-0000-4000-8000-0000000000b1', p_type::attendance_event_type, 'MANUAL',
    least(p_at, now()), now(), attendance_local_date(least(p_at, now())), p_actor,
    'Synthetic review', e(p_sup), p_corr, p_scope::attendance_void_scope);
$f$;
-- request by the linked account
CREATE FUNCTION preq(p_n int, p_kind text, p_prop jsonb, p_basis int DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date, kind, proposed, reason, basis_head_event_id, updated_at)
  VALUES (('00000000-0000-4000-c000-'||lpad(p_n::text,12,'0'))::uuid, '00000000-0000-4000-8000-0000000000b1',
          '00000000-0000-4000-8000-0000000000a2', '2026-12-02', p_kind::attendance_correction_kind, p_prop, 'Synthetic request', e(p_basis), now()); $f$;
CREATE FUNCTION pacc(p_n int, p_result int, p_by uuid DEFAULT '00000000-0000-4000-8000-0000000000a1') RETURNS void LANGUAGE sql AS $f$
  UPDATE attendance_correction_requests SET status = 'ACCEPTED', decided_by_id = p_by, decision_reason = 'Synthetic decision',
    decided_at = now(), result_event_id = e(p_result), version = version + 1
  WHERE id = ('00000000-0000-4000-c000-'||lpad(p_n::text,12,'0'))::uuid; $f$;
CREATE FUNCTION pexc(p_n int, p_type text, p_session int, p_break int DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, session_id, break_id, dedupe_key, updated_at)
  VALUES (('00000000-0000-4000-b000-'||lpad(p_n::text,12,'0'))::uuid, '00000000-0000-4000-8000-0000000000b1', '2026-12-02',
          p_type::attendance_exception_type, CASE WHEN p_type = 'MISSING_CLOCK_OUT' THEN 'BLOCKS_APPROVAL' ELSE 'REVIEW' END::attendance_exception_severity,
          s(p_session), b(p_break), 'rev:'||p_type||':'||p_n, now()); $f$;
CREATE FUNCTION psup(p_n int, p_reason text DEFAULT 'EVIDENCE_CORRECTED') RETURNS void LANGUAGE sql AS $f$
  UPDATE attendance_exceptions SET status = 'SUPERSEDED', superseded_at = now(), superseded_reason = p_reason
  WHERE id = ('00000000-0000-4000-b000-'||lpad(p_n::text,12,'0'))::uuid; $f$;

COMMIT;

-- r7 synthetic helpers (test DB only; never in a migration)
-- an UNRESOLVED capture session S6 on 2026-12-03 (CLOCK_IN e60) with an OPEN MISSING_CLOCK_OUT x30
CREATE FUNCTION punres(p_s int, p_m int) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date)
  VALUES (e(p_m), '00000000-0000-4000-8000-0000000000b1', 'SESSION_UNRESOLVED', 'SYSTEM', now(), now(), attendance_local_date(now()));
  UPDATE timed_sessions SET status = 'UNRESOLVED', unresolved_event_id = e(p_m),
    horizon_at = least(now(), start_at + make_interval(mins => max_session_minutes)) WHERE id = s(p_s); $f$;
-- a new RECONSTRUCTED session (missing-punch CLOCK_IN recovery), rules copied from session p_like
CREATE FUNCTION pnew(p_new int, p_like int, p_start_ev int, p_start timestamptz, p_end_ev int, p_end timestamptz) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, end_event_id, start_at, end_at, horizon_at,
    session_rules_revision_id, max_session_minutes, long_session_minutes, policy_revision_ids, status, origin, updated_at)
  SELECT s(p_new), person_id, attendance_local_date(p_start), e(p_start_ev), e(p_end_ev), p_start, p_end,
    p_start + make_interval(mins => max_session_minutes), session_rules_revision_id, max_session_minutes, long_session_minutes,
    policy_revision_ids, 'CLOSED', 'RECONSTRUCTED', now()
  FROM timed_sessions WHERE id = s(p_like); $f$;
CREATE FUNCTION x(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('00000000-0000-4000-b000-'||lpad(n::text,12,'0'))::uuid $f$;
CREATE FUNCTION q(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('00000000-0000-4000-c000-'||lpad(n::text,12,'0'))::uuid $f$;
-- resolve / dismiss an exception as p_by with p_reason
CREATE FUNCTION pres(p_x int, p_status text DEFAULT 'RESOLVED', p_by uuid DEFAULT '00000000-0000-4000-8000-0000000000a1',
                     p_reason text DEFAULT 'Synthetic decision') RETURNS void LANGUAGE sql AS $f$
  UPDATE attendance_exceptions SET status = p_status::attendance_exception_status, resolved_by_id = p_by,
    resolution_reason = p_reason, resolved_at = now(), version = version + 1 WHERE id = x(p_x); $f$;
-- the B-19 audit row
CREATE FUNCTION paud(p_x int, p_q int, p_basis text DEFAULT 'correction_request_accepted',
                     p_by uuid DEFAULT '00000000-0000-4000-8000-0000000000a1') RETURNS void LANGUAGE sql AS $f$
  INSERT INTO audit_events (id, actor_type, actor_user_id, action, outcome, source, subject_type, subject_id, reason, details)
  VALUES (gen_random_uuid(), 'USER', p_by, 'attendance.exception.resolved', 'SUCCESS', 'API', 'attendance_exception',
          x(p_x)::text, 'Synthetic decision', jsonb_build_object('basis', p_basis, 'correctionRequestId', q(p_q)::text)); $f$;
-- raise a MISSING_CLOCK_IN for an orphan clock-out
CREATE FUNCTION pmci(p_x int, p_ev int, p_date date, p_key text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key, updated_at)
  VALUES (x(p_x), '00000000-0000-4000-8000-0000000000b1', p_date, 'MISSING_CLOCK_IN', 'REVIEW', e(p_ev), p_key, now()); $f$;
