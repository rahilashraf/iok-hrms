-- Read-only: the Owner account(s) and their recovery-relevant state. Changes nothing.
SELECT u.id, u.email, u.status, u.credential_state, u.person_id IS NOT NULL AS linked_to_person,
       u.failed_login_count, u.locked_until,
       (SELECT count(*) FROM totp_credentials t WHERE t.user_id = u.id AND t.status = 'ACTIVE') AS active_authenticators,
       (SELECT count(*) FROM recovery_codes c WHERE c.user_id = u.id AND c.used_at IS NULL AND c.revoked_at IS NULL) AS unused_recovery_codes,
       (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.absolute_expires_at > now()) AS live_sessions,
       (SELECT count(*) FROM password_reset_tokens r WHERE r.user_id = u.id AND r.status = 'PENDING') AS pending_resets
  FROM users u
 WHERE EXISTS (SELECT 1 FROM user_role_grants g JOIN roles r ON r.id = g.role_id
                WHERE g.user_id = u.id AND r.key = 'OWNER' AND r.is_active
                  AND g.scope_type = 'ORGANIZATION'
                  AND g.revoked_at IS NULL AND g.valid_from <= now()
                  AND (g.valid_until IS NULL OR g.valid_until > now()))
 ORDER BY u.email;
