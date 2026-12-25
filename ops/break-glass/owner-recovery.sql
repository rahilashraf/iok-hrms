-- IOK-HRMS database break-glass: sole-Owner account recovery (docs/BACKUP-RECOVERY.md §6a (d)).
-- Procedure version 1 (O-SA1). Manual SQL, run with psql as the PostgreSQL SUPERUSER, connected to
-- the application database, during a declared break-glass window. Read docs/BACKUP-RECOVERY.md §6a (d) first.
--
-- What it does, in ONE transaction, to ONE existing account that is an active, unlinked Owner:
--   * revokes every authenticator (TOTP secrets erased), unused recovery code and open MFA challenge
--     (revocation_reason 'break_glass');
--   * signs the account out everywhere (sessions revoked: PASSWORD_RESET in full mode, MFA_RESET in
--     mfa_only mode);
--   * clears the temporary sign-in lockout and bumps the account version (voids in-flight sign-ins);
--   * full mode only: blocks the current password (credential_state RESET_REQUIRED), revokes any
--     pending reset link and issues ONE new one-time password-reset link through the application's
--     own reset mechanism (password_reset_tokens; only the SHA-256 of the token is stored);
--   * writes one audit_events row (action identity.break_glass.owner_recovery, actor CLI) naming the
--     operator, the reason, the mode and the counts.
-- It never creates an account, never creates or changes a role, a grant or an invitation, never
-- writes a password hash and never touches another account. Any failed guard raises an exception
-- and the whole transaction is rolled back (nothing changes).
--
-- Required psql variables (set with \set before \i, or -v on the command line):
--   target_email    the Owner account's sign-in email
--   target_user_id  the same account's id (from ops/break-glass/lookup.sql)
--   reason          why break-glass is needed (20-1000 characters; stored in the audit row)
--   operator        who runs this (2-100 characters; stored in the audit row)
-- Optional:
--   mode            full (default): MFA reset + password-reset link;  mfa_only: MFA reset only
--   link_minutes    validity of the reset link, 10-60 (default 30)
--   app_url         the web app origin, e.g. https://hrms.example.org, to print a complete link
--                   (a trailing slash is stripped)
--
-- Output: on success, the audit row id, and (full mode) the one-time reset link. The link is a
-- secret: it is printed once to this terminal and stored nowhere else. Never redirect this
-- script's output to a file or log.

\set ON_ERROR_STOP on
\set QUIET on

-- Missing variables become empty strings, which the guards below refuse (raise + roll back).
\if :{?target_email}
\else
  \set target_email ''
\endif
\if :{?target_user_id}
\else
  \set target_user_id ''
\endif
\if :{?reason}
\else
  \set reason ''
\endif
\if :{?operator}
\else
  \set operator ''
\endif
\if :{?mode}
\else
  \set mode full
\endif
\if :{?link_minutes}
\else
  \set link_minutes 30
\endif
\if :{?app_url}
\else
  \set app_url ''
\endif

BEGIN;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

-- Hand the psql variables to the DO block (psql does not substitute inside dollar quotes).
SELECT concat(set_config('breakglass.target_email', :'target_email', true),
              set_config('breakglass.target_user_id', :'target_user_id', true),
              set_config('breakglass.reason', :'reason', true),
              set_config('breakglass.operator', :'operator', true),
              set_config('breakglass.mode', :'mode', true),
              set_config('breakglass.link_minutes', :'link_minutes', true)) IS NOT NULL AS ok \gset bg_unused_

DO $breakglass$
DECLARE
  v_email     text := btrim(current_setting('breakglass.target_email'));
  v_id_text   text := btrim(current_setting('breakglass.target_user_id'));
  v_reason    text := btrim(current_setting('breakglass.reason'));
  v_operator  text := btrim(current_setting('breakglass.operator'));
  v_mode      text := lower(btrim(current_setting('breakglass.mode')));
  v_min_text  text := btrim(current_setting('breakglass.link_minutes'));
  v_minutes   integer;
  v_id        uuid;
  v_now       timestamptz := date_trunc('milliseconds', now());
  v_matches   integer;
  v_owners    integer;
  u           record;
  n_totp      integer := 0;
  n_codes     integer := 0;
  n_chall     integer := 0;
  n_sessions  integer := 0;
  n_resets    integer := 0;
  v_token     text := '';
  v_reset_id  uuid;
  v_expires   timestamptz;
  v_audit_id  uuid := gen_random_uuid();
BEGIN
  -- 0. Who runs it.
  IF NOT coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN
    RAISE EXCEPTION 'break-glass: run as a PostgreSQL superuser (current user % is not one)', current_user;
  END IF;

  -- 1. Inputs.
  IF v_email = '' OR position('@' IN v_email) < 2 THEN
    RAISE EXCEPTION 'break-glass: target_email is required';
  END IF;
  IF v_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'break-glass: target_user_id is required and must be the account''s UUID';
  END IF;
  v_id := v_id_text::uuid;
  IF char_length(v_reason) < 20 OR char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION 'break-glass: reason is required (20 to 1000 characters; got %)', char_length(v_reason);
  END IF;
  IF char_length(v_operator) < 2 OR char_length(v_operator) > 100 THEN
    RAISE EXCEPTION 'break-glass: operator is required (2 to 100 characters)';
  END IF;
  IF v_mode NOT IN ('full', 'mfa_only') THEN
    RAISE EXCEPTION 'break-glass: mode must be full or mfa_only (got %)', v_mode;
  END IF;
  IF v_min_text !~ '^[0-9]{1,3}$' OR v_min_text::integer NOT BETWEEN 10 AND 60 THEN
    RAISE EXCEPTION 'break-glass: link_minutes must be a whole number from 10 to 60';
  END IF;
  v_minutes := v_min_text::integer;

  -- 2. The application's access-control lock (exclusive, as for grant changes), then the account row.
  PERFORM pg_catalog.pg_advisory_xact_lock(7100410400);

  SELECT count(*) INTO v_matches FROM public.users WHERE email = v_email::public.citext;
  IF v_matches <> 1 THEN
    RAISE EXCEPTION 'break-glass: target_email matches % accounts (exactly 1 required)', v_matches;
  END IF;
  SELECT id, status::text AS status, credential_state::text AS credential_state, person_id, version
    INTO u
    FROM public.users WHERE email = v_email::public.citext
    FOR UPDATE;
  IF u.id <> v_id THEN
    RAISE EXCEPTION 'break-glass: target_email and target_user_id identify different accounts';
  END IF;
  IF u.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'break-glass: the account is % (only an ACTIVE Owner account can be recovered)', u.status;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.user_role_grants g JOIN public.roles r ON r.id = g.role_id
     WHERE g.user_id = u.id AND r.key = 'OWNER' AND r.is_active
       AND g.scope_type = 'ORGANIZATION' AND g.revoked_at IS NULL
       AND g.valid_from <= v_now AND (g.valid_until IS NULL OR g.valid_until > v_now)
  ) THEN
    RAISE EXCEPTION 'break-glass: the account does not hold an active, organization-wide Owner grant';
  END IF;
  IF u.person_id IS NOT NULL THEN
    -- Same rule as bootstrap-owner (B13-6/B13-8): never hand a link for an account linked to a Person.
    RAISE EXCEPTION 'break-glass: the account is linked to a Person; this procedure covers only the unlinked Owner account (see docs/BACKUP-RECOVERY.md §6a (d), Limitations)';
  END IF;
  IF v_mode = 'full' AND u.credential_state NOT IN ('PASSWORD_SET', 'RESET_REQUIRED') THEN
    RAISE EXCEPTION 'break-glass: the account has no password (credential state %)', u.credential_state;
  END IF;
  IF v_mode = 'mfa_only' AND u.credential_state <> 'PASSWORD_SET' THEN
    RAISE EXCEPTION 'break-glass: mfa_only needs a usable password (credential state %); use mode full', u.credential_state;
  END IF;
  SELECT count(DISTINCT g.user_id) INTO v_owners
    FROM public.user_role_grants g JOIN public.roles r ON r.id = g.role_id
    JOIN public.users o ON o.id = g.user_id
   WHERE r.key = 'OWNER' AND r.is_active AND g.scope_type = 'ORGANIZATION' AND g.revoked_at IS NULL
     AND o.status = 'ACTIVE' AND g.valid_from <= v_now AND (g.valid_until IS NULL OR g.valid_until > v_now);

  -- 3. Second factor: authenticators (secrets erased), unused recovery codes, open challenges.
  UPDATE public.totp_credentials
     SET status = 'REVOKED', secret_ciphertext = NULL, key_id = NULL, revoked_at = v_now,
         revoked_by_id = NULL, revocation_reason = 'break_glass'
   WHERE user_id = u.id AND status IN ('ACTIVE', 'PENDING');
  GET DIAGNOSTICS n_totp = ROW_COUNT;
  UPDATE public.recovery_codes SET revoked_at = v_now
   WHERE user_id = u.id AND used_at IS NULL AND revoked_at IS NULL;
  GET DIAGNOSTICS n_codes = ROW_COUNT;
  UPDATE public.mfa_challenges SET revoked_at = v_now, revocation_reason = 'break_glass'
   WHERE user_id = u.id AND consumed_at IS NULL AND revoked_at IS NULL;
  GET DIAGNOSTICS n_chall = ROW_COUNT;

  -- 4. Every session of this account.
  UPDATE public.sessions
     SET revoked_at = v_now,
         revoked_reason = (CASE WHEN v_mode = 'full' THEN 'PASSWORD_RESET' ELSE 'MFA_RESET' END)::public.session_revocation_reason
   WHERE user_id = u.id AND revoked_at IS NULL;
  GET DIAGNOSTICS n_sessions = ROW_COUNT;

  -- 5. Full mode: the application's own one-time password-reset link (as PasswordResetService.issueLocked).
  IF v_mode = 'full' THEN
    UPDATE public.password_reset_tokens SET status = 'REVOKED', revoked_at = v_now
     WHERE user_id = u.id AND status = 'PENDING';
    GET DIAGNOSTICS n_resets = ROW_COUNT;
    -- 43 base64url characters (the application's one-time token format) from SHA-256 over three
    -- gen_random_uuid() values (PostgreSQL's strong random source; 366 random bits in).
    v_token := translate(rtrim(encode(sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())
                                              || uuid_send(gen_random_uuid())), 'base64'), '='), '+/', '-_');
    IF v_token !~ '^[A-Za-z0-9_-]{43}$' THEN
      RAISE EXCEPTION 'break-glass: internal error generating the link token';
    END IF;
    v_expires := v_now + make_interval(mins => v_minutes);
    -- issued_by_id is NOT NULL and has no foreign key by design; there is no issuing user, so it names
    -- the account itself. issuer_trusted = true, as for the bootstrap-owner operator link (B13-8): the
    -- account is an unlinked Owner (checked above). The audit row records the real operator.
    INSERT INTO public.password_reset_tokens
      (id, user_id, token_hash, status, created_at, expires_at, issued_by_id, issuer_trusted)
    VALUES (gen_random_uuid(), u.id, sha256(convert_to(v_token, 'UTF8')), 'PENDING', v_now, v_expires,
            u.id, true)
    RETURNING id INTO v_reset_id;
  END IF;

  -- 6. The account: lockout cleared, version bumped; full mode blocks the old password.
  UPDATE public.users
     SET credential_state = CASE WHEN v_mode = 'full' THEN 'RESET_REQUIRED'::public.credential_state
                                 ELSE credential_state END,
         version = version + 1, failed_login_count = 0, locked_until = NULL, updated_at = v_now
   WHERE id = u.id;

  -- 7. Audit, in the same transaction (audit_events is append-only; created_xid is stamped by trigger).
  INSERT INTO public.audit_events
    (id, occurred_at, actor_type, actor_label, action, outcome, source, subject_type, subject_id,
     reason, details, ip_address)
  VALUES (v_audit_id, v_now, 'CLI', left('break-glass by ' || v_operator, 200),
          'identity.break_glass.owner_recovery', 'SUCCESS', 'CLI', 'user', u.id::text, v_reason,
          jsonb_strip_nulls(jsonb_build_object(
            'procedure', 'BACKUP-RECOVERY.md 6a(d) v1',
            'mode', v_mode,
            'databaseUser', session_user::text,
            'revokedAuthenticators', n_totp,
            'revokedRecoveryCodes', n_codes,
            'revokedChallenges', n_chall,
            'signedOutCount', n_sessions,
            'supersededResets', n_resets,
            'resetId', v_reset_id,
            'expiresAt', to_char(v_expires AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'passwordResetRequired', v_mode = 'full',
            'enrollmentRequired', true,
            'activeOwners', v_owners)),
          inet_client_addr());

  PERFORM set_config('breakglass.out_audit_id', v_audit_id::text, true);
  PERFORM set_config('breakglass.out_user_id', u.id::text, true);
  PERFORM set_config('breakglass.out_token', v_token, true);
  PERFORM set_config('breakglass.out_expires',
                     coalesce(to_char(v_expires AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''), true);
  PERFORM set_config('breakglass.out_summary',
                     format('mode=%s authenticators=%s recovery_codes=%s challenges=%s sessions=%s superseded_resets=%s active_owners=%s',
                            v_mode, n_totp, n_codes, n_chall, n_sessions, n_resets, v_owners), true);
END
$breakglass$;

SELECT current_setting('breakglass.out_audit_id') AS audit_id,
       current_setting('breakglass.out_user_id') AS user_id,
       current_setting('breakglass.out_token') AS token,
       current_setting('breakglass.out_expires') AS expires,
       current_setting('breakglass.out_summary') AS summary,
       (current_setting('breakglass.out_token') <> '')::int AS has_token \gset bg_

COMMIT;

-- A trailing slash in app_url would give '//reset-password'; strip it.
SELECT rtrim(:'app_url', '/') AS app_origin \gset bg_

\unset QUIET
\echo 'BREAK-GLASS COMMITTED.'
\echo '  account   :' :bg_user_id
\echo '  audit row :' :bg_audit_id
\echo '  changes   :' :bg_summary
\if :bg_has_token
  \echo '  ONE-TIME PASSWORD-RESET LINK (secret, single use, expires at' :bg_expires'):'
  \echo '   ' :bg_app_origin'/reset-password#token=':bg_token
  \echo '  (If app_url was not set, put the web app origin, https://<app host>, in front of it.)'
\else
  \echo '  mode mfa_only: password unchanged. Sign in with it, then enrol a new authenticator.'
\endif
\unset bg_token
\unset bg_app_origin
\unset bg_has_token
\unset bg_unused_ok
