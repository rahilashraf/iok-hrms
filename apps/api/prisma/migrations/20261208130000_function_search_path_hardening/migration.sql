-- Database-function search_path hardening (OPEN-DECISIONS §0u; Batch 4.6-min B design D-19).
--
-- Every application function on `main` resolved its unqualified table, type, function and operator
-- names through the CALLER's search_path. A session that changed its search_path, or created a
-- temporary table (pg_temp is searched first for relations unless it is listed), could make a
-- guard read or write a different object than intended. This migration pins the approved
-- search_path on each existing application function:
--
--   pg_catalog first  - a same-signature object elsewhere cannot shadow a built-in function or
--                       operator (a closer-matching overload created in public still can: only
--                       role separation, B13-5, removes CREATE on public; see the notes §3);
--   public            - the application schema (and the citext and btree_gist extensions);
--   pg_temp last      - temporary objects can never shadow an application relation.
--
-- * ALTER FUNCTION ... SET changes only the function's configuration (pg_proc.proconfig). The body,
--   signature, volatility, strictness, parallel safety, owner, privileges, SECURITY INVOKER and
--   every trigger and constraint that uses the function are unchanged. No data is read or written.
-- * The list is explicit (the inventory of `main` at 9428e70: 116 functions, all owned by the
--   migration role, none SECURITY DEFINER, none an extension member). A missing function fails the
--   migration. Extension functions (citext, btree_gist) are not application functions and are
--   not altered.
-- * The final block refuses to finish if any non-extension function in a non-system schema lacks
--   exactly the pin or carries any other setting, for example one created out of band on a
--   drifted database. That is an incident: investigate; never `prisma migrate resolve --applied`
--   this migration.
-- * CREATE OR REPLACE FUNCTION without the SET clause silently drops the pin. Every later
--   migration that creates or replaces a function must include
--   `SET search_path = pg_catalog, public, pg_temp`; the committed read-only check
--   `prisma/checks/function-search-path.sql` and the integration test detect a lost pin.
--
-- Prisma 7 sends this file as one multi-statement query, which PostgreSQL runs as one implicit
-- transaction: everything applies or nothing does.
SET LOCAL lock_timeout = '5s';

ALTER FUNCTION public.access_active_owner_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.access_grant_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.access_role_permission_delegable_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.access_system_role_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_containment_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_context_created() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_context_history_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_context_history_insert_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_context_history_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_context_history_update_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_context_transition() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_coverage_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_lifecycle_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_schedule_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_supervision_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignment_transition_cut(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignments_position_revision_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.assignments_transfer_revision_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_allocation_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_append_only() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_correction_request_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_day_assignment_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_event_insert_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_exception_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_identity_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_job_watermark_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_local_date(timestamp with time zone) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_number_reservation_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policies_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_bindings_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_bindings_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_bindings_insert_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_history_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_revisions_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_revisions_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_policy_revisions_insert_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_recompute_request_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.attendance_request_key_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.audit_events_reject_modification() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_assignment_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_assignment_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_free_of_duties(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_requirement_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_requirement_coverage_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_requirement_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.coverage_requirements_fit_duty(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.document_latest_decision(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.document_storage_objects_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.document_verifications_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.documents_append_only() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.documents_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.duty_free_of_coverage(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.eligibility_requirement_enforcement_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.eligibility_requirements_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.engagement_containment_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.engagement_lifecycle_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.identity_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.kiosk_append_only() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.kiosk_auth_attempt_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.kiosk_device_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.kiosk_interaction_token_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.kiosk_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.kiosk_nonce_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.notification_insert_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.notification_update_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.organization_deactivation_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.organization_identity_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.organization_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.organization_today() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.overlap_authorization_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.overlap_authorization_coverage_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.overlap_authorization_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.overlap_authorization_occurrence_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_age_protected(public.age_category,date,date) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_contact_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_details_slot_protection_trigger() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_display_name(character varying,character varying,character varying) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_protected_details_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_qualifications_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_qualifications_revision_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.person_slot_protection_check(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.persons_anchor_grants_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.persons_slot_protection_trigger() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.presence_confirmation_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.program_oversight_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.program_work_location_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.qualification_evidence_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.qualification_verifications_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.responsibility_slot_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.responsibility_slot_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.responsibility_slot_integrity(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.schedule_append_only() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.schedule_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.schedule_template_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.schedule_template_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.schedule_weekdays_valid(smallint[]) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.scheduling_settings_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.scheduling_settings_no_delete() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.session_break_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.shift_occurrence_commit_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.shift_occurrence_coverage_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.shift_occurrence_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.shift_occurrence_slot_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.supervision_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.timed_session_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.user_person_link_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.user_role_grant_scope_ref() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.user_role_grants_anchor_validity() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.workforce_append_only() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.workforce_document_versions_insert_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.workforce_document_versions_update_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.workforce_documents_count_check() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.workforce_documents_guard() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.workforce_no_delete() SET search_path = pg_catalog, public, pg_temp;

DO $$
DECLARE
  missing text;
BEGIN
  -- Exactly one setting, the pin: a function carrying any other setting (for example a guard's
  -- bypass flag) is refused too. Operators are schema-qualified so the session's search_path
  -- cannot change the result.
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                                                 pg_catalog.pg_get_function_identity_arguments(p.oid)),
                               ', ' ORDER BY n.nspname, p.proname)
    INTO missing
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE p.prokind OPERATOR(pg_catalog.=) ANY (ARRAY['f', 'p']::pg_catalog."char"[])
     AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
     AND pg_catalog.left(n.nspname::pg_catalog.text, 3) OPERATOR(pg_catalog.<>) 'pg_'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) p.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
     AND NOT coalesce(p.proconfig OPERATOR(pg_catalog.=)
                      ARRAY['search_path=pg_catalog, public, pg_temp']::pg_catalog.text[], false);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'application functions without exactly the required search_path pin: %', missing
      USING ERRCODE = 'invalid_function_definition',
            HINT = 'The database differs from the committed migrations. Investigate before deploying (DEPLOYMENT.md, function search_path check).';
  END IF;
END $$;
