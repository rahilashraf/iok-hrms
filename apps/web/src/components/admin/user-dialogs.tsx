'use client';

import {
  type Grant,
  grantSchema,
  programListResponseSchema,
  roleListResponseSchema,
  type ScopeType,
  type UserDetail,
  userDetailSchema,
} from '@iok/contracts';
import { useEffect, useRef, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, apiRequest } from '@/lib/api-client';
import { assignedPeopleAvailability, grantableRoles, grantableScopesOf } from '@/lib/access-logic';
import { SCOPE_HELP, SCOPE_LABEL } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { toApiError, useApiQuery } from '@/lib/use-api';

/**
 * Change the display name (`PATCH /users/:id`, the only editable field in Phase 1). The
 * account's `version` guards against overwriting someone else's change: on `409` the dialog
 * explains and offers to load the current values. The parent keys this dialog by version,
 * so loading the latest details starts a fresh form.
 */
export function EditNameDialog({
  user,
  open,
  onClose,
  onSaved,
  onReload,
}: {
  user: UserDetail;
  open: boolean;
  onClose: () => void;
  onSaved: (user: UserDetail) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const [name, setName] = useState(user.displayName);
  const [reason, setReason] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    setName(user.displayName);
    setReason('');
    setFieldError(null);
    setError(null);
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return setFieldError('Enter a name.');
    if (trimmed.length > 200) return setFieldError('Use 200 characters or fewer.');
    if (trimmed === user.displayName) return setFieldError('The name has not changed.');
    setFieldError(null);
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest(`/users/${user.id}`, {
        method: 'PATCH',
        csrfToken,
        schema: userDetailSchema,
        body: {
          version: user.version,
          displayName: trimmed,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      });
      setReason('');
      onSaved(res.data);
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }

  const conflict = error?.code === 'CONFLICT';
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Edit user"
      description="Only the display name can be changed. Email addresses cannot be changed in this version."
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form="edit-user-form" loading={busy}>
            Save changes
          </Button>
        </>
      }
    >
      {conflict ? (
        <Alert tone="warning" title="Someone else changed this account">
          <p>Your change was not saved. Load the latest details, then make your change again.</p>
          <Button variant="secondary" className="mt-2" onClick={onReload}>
            Load latest details
          </Button>
        </Alert>
      ) : error ? (
        <ApiErrorAlert error={error} />
      ) : null}
      <form id="edit-user-form" noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        <Field
          label="Display name"
          value={name}
          maxLength={200}
          onChange={(e) => setName(e.target.value)}
          error={fieldError}
          autoComplete="off"
        />
        <Field
          label="Email address"
          value={user.email}
          disabled
          readOnly
          hint="Sign-in identity. Not editable."
        />
        <TextArea
          label="Reason (optional)"
          hint="Recorded in the audit log."
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
      </form>
    </Dialog>
  );
}

/** `YYYY-MM-DD` → the end of that local day as ISO, if it is still in the future. */
function endOfDayIfFuture(date: string): string | undefined {
  const end = new Date(`${date}T23:59:59`);
  return Number.isNaN(end.getTime()) || end.getTime() <= Date.now() ? undefined : end.toISOString();
}

/**
 * Grant a role (`POST /access/grants`). Only roles the signed-in user could plausibly grant
 * are offered; the API applies the delegation rules (Owner only by an Owner, never to
 * oneself, never beyond one's own permissions, account control) and is the final word.
 *
 * Batch 2.9 adds the unit scopes: PROGRAM (an active program, chosen from the program list)
 * and ASSIGNED_PEOPLE ("People they supervise"), whose anchor the API derives from the
 * account's own linked Person; the dialog never sends or lets anyone choose a Person.
 * DEPARTMENT is never offered. A review step shows exactly what will be granted.
 */
export function GrantRoleDialog({
  user,
  open,
  onClose,
  onGranted,
}: {
  user: UserDetail;
  open: boolean;
  onClose: () => void;
  onGranted: (grant: Grant) => void;
}) {
  const { csrfToken, isOwner } = useSession();
  const roles = useApiQuery(open ? '/access/roles' : null, roleListResponseSchema);
  const [roleId, setRoleId] = useState('');
  const [scope, setScope] = useState<ScopeType | ''>('');
  const [programId, setProgramId] = useState('');
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const [reviewing, setReviewing] = useState(false);
  // Review M2: the confirm button is armed shortly after the review appears, and focus moves
  // to the summary, so a double click or a repeated Enter cannot skip the review.
  const [armed, setArmed] = useState(false);
  const summaryRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reviewing) return;
    summaryRef.current?.focus();
    const timer = setTimeout(() => setArmed(true), 400);
    return () => clearTimeout(timer);
  }, [reviewing]);
  const [errors, setErrors] = useState<{
    role?: string;
    scope?: string;
    program?: string;
    until?: string;
  }>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const available = roles.data ? grantableRoles(roles.data.roles, isOwner) : [];
  const role = available.find((r) => r.id === roleId);
  const scopes = role ? grantableScopesOf(role) : [];
  const assigned = assignedPeopleAvailability(user.person);
  const usable = scopes.filter((s) => s !== 'ASSIGNED_PEOPLE' || assigned.available);
  const chosenScope: ScopeType | undefined =
    scope && usable.includes(scope) ? scope : usable.length === 1 ? usable[0] : undefined;
  const programs = useApiQuery(
    open && chosenScope === 'PROGRAM'
      ? '/organization/programs?status=ACTIVE&pageSize=100&sort=name'
      : null,
    programListResponseSchema,
  );
  const program = programs.data?.items.find((p) => p.id === programId);
  const isOwnerRole = role?.key === 'OWNER';
  const unitScope = chosenScope === 'PROGRAM' || chosenScope === 'ASSIGNED_PEOPLE';

  function leaveReview() {
    setReviewing(false);
    setArmed(false);
  }

  function close() {
    if (busy) return;
    setRoleId('');
    setScope('');
    setProgramId('');
    setUntil('');
    setReason('');
    leaveReview();
    setErrors({});
    setError(null);
    onClose();
  }

  function validate(): { validUntil?: string } | null {
    const next: typeof errors = {};
    if (!role) next.role = 'Choose a role.';
    else if (!chosenScope) next.scope = 'Choose what the role covers.';
    if (chosenScope === 'PROGRAM' && !program) next.program = 'Choose an active program.';
    let validUntil: string | undefined;
    if (until && !isOwnerRole) {
      validUntil = endOfDayIfFuture(until);
      if (!validUntil) next.until = 'Choose a date in the future.';
    }
    setErrors(next);
    return Object.keys(next).length > 0 ? null : validUntil ? { validUntil } : {};
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const checked = validate();
    if (!checked || !role || !chosenScope) return;
    if (!reviewing) {
      setError(null);
      setReviewing(true);
      return;
    }
    if (!armed) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest('/access/grants', {
        method: 'POST',
        csrfToken,
        schema: grantSchema,
        body: {
          userId: user.id,
          roleId: role.id,
          scopeType: chosenScope,
          ...(chosenScope === 'PROGRAM' && program ? { scopeId: program.id } : {}),
          ...(checked.validUntil ? { validUntil: checked.validUntil } : {}),
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      });
      setRoleId('');
      setScope('');
      setProgramId('');
      setUntil('');
      setReason('');
      leaveReview();
      onGranted(res.data);
    } catch (err) {
      setError(toApiError(err));
      leaveReview();
    } finally {
      setBusy(false);
    }
  }

  const scopeText = !chosenScope
    ? ''
    : chosenScope === 'PROGRAM'
      ? `Program: ${program?.name ?? ''}`
      : SCOPE_LABEL[chosenScope];
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Assign a role"
      description={`${user.displayName} · ${user.email}`}
      size="lg"
      footer={
        <>
          {reviewing ? (
            <Button variant="secondary" onClick={() => leaveReview()} disabled={busy}>
              Back
            </Button>
          ) : (
            <Button variant="secondary" onClick={close} disabled={busy}>
              Cancel
            </Button>
          )}
          {reviewing ? (
            <Button key="assign" type="submit" form="grant-form" loading={busy} disabled={!armed}>
              Assign role
            </Button>
          ) : (
            <Button key="review" type="submit" form="grant-form">
              Review
            </Button>
          )}
        </>
      }
    >
      {error ? <ApiErrorAlert error={error} /> : null}
      {roles.loading ? <Spinner label="Loading roles" /> : null}
      {roles.error ? <ApiErrorAlert error={roles.error} title="Roles could not be loaded" /> : null}
      <form id="grant-form" noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        {reviewing && role && chosenScope ? (
          <div
            ref={summaryRef}
            tabIndex={-1}
            aria-label="Review the role to assign"
            className="space-y-3 focus:outline-none"
          >
            <Alert tone="info" title="Check before assigning">
              The change applies on the person’s next request.
            </Alert>
            <dl className="grid gap-3 rounded-control border border-line px-4 py-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-ink-muted">Role</dt>
                <dd className="text-ink">{role.name}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Covers</dt>
                <dd className="text-ink">{scopeText}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Ends</dt>
                <dd className="text-ink">{until && !isOwnerRole ? until : 'No end date'}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Person</dt>
                <dd className="text-ink">{user.displayName}</dd>
              </div>
            </dl>
            {unitScope ? (
              <p className="text-sm text-ink-muted">
                {chosenScope === 'ASSIGNED_PEOPLE'
                  ? assigned.explanation
                  : 'Covers that program’s current and upcoming work and the people doing it.'}{' '}
                A program or supervisor role requires two-step verification at sign-in.
              </p>
            ) : null}
          </div>
        ) : (
          <>
            <Select
              label="Role"
              value={roleId}
              onChange={(e) => {
                setRoleId(e.target.value);
                setScope('');
                setProgramId('');
              }}
              error={errors.role}
              options={[
                { value: '', label: 'Choose a role' },
                ...available.map((r) => ({ value: r.id, label: r.name })),
              ]}
            />
            {role?.description ? (
              <p className="-mt-2 text-sm text-ink-muted">{role.description}</p>
            ) : null}
            {role ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium text-ink">Covers</legend>
                <div className="space-y-2">
                  {scopes.map((s) => {
                    const disabled = s === 'ASSIGNED_PEOPLE' && !assigned.available;
                    const help =
                      s === 'ASSIGNED_PEOPLE' ? assigned.explanation : (SCOPE_HELP[s] ?? '');
                    const helpId = `grant-scope-${s}-help`;
                    return (
                      <label
                        key={s}
                        className={`flex min-h-11 items-start gap-3 rounded-control border border-line px-3 py-2.5 text-sm transition-colors ${
                          disabled ? 'text-ink-subtle' : 'cursor-pointer text-ink hover:bg-canvas'
                        }`}
                      >
                        <input
                          type="radio"
                          name="grant-scope"
                          className="mt-0.5 size-5 shrink-0 accent-brand-600"
                          checked={chosenScope === s}
                          disabled={disabled}
                          aria-describedby={helpId}
                          onChange={() => setScope(s)}
                        />
                        <span>
                          <span className="font-medium">{SCOPE_LABEL[s]}</span>
                          <span id={helpId} className="block text-ink-muted">
                            {help}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
                {errors.scope ? <p className="text-sm text-danger-700">{errors.scope}</p> : null}
              </fieldset>
            ) : null}
            {chosenScope === 'PROGRAM' ? (
              programs.error ? (
                <ApiErrorAlert error={programs.error} title="Programs could not be loaded" />
              ) : programs.loading && !programs.data ? (
                <Spinner label="Loading programs" />
              ) : (
                <Select
                  label="Program"
                  value={programId}
                  error={errors.program}
                  hint="Only active programs can be chosen."
                  onChange={(e) => setProgramId(e.target.value)}
                  options={[
                    { value: '', label: 'Choose a program' },
                    ...(programs.data?.items ?? []).map((p) => ({ value: p.id, label: p.name })),
                  ]}
                />
              )
            ) : null}
            {isOwnerRole ? (
              <Alert tone="warning" title="Owner is the most powerful role">
                Owners control every part of IOK HRMS, including roles and other Owners. Owner
                grants are permanent until revoked by another Owner.
              </Alert>
            ) : role ? (
              <Field
                label="Ends on (optional)"
                type="date"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                error={errors.until}
                hint="Leave empty for a grant with no end date. Starts immediately."
              />
            ) : null}
            <TextArea
              label="Reason (optional)"
              hint="Recorded in the audit log."
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
            />
          </>
        )}
      </form>
    </Dialog>
  );
}
