'use client';

import {
  type InvitationIssuedResponse,
  invitationIssuedResponseSchema,
  invitationListResponseSchema,
  type InvitationSummary,
  invitationSummarySchema,
} from '@iok/contracts';
import { MailPlus, RefreshCw, UserPlus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { type ApiError, apiRequest } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { INVITATION_STATUS, SCOPE_SHORT } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { toApiError, useApiQuery } from '@/lib/use-api';
import { InviteDialog } from './invite-dialog';
import { OneTimeLinkResult } from './one-time-link';
import {
  IdentityVerificationField,
  type IdentityVerificationMethod,
} from './identity-verification-field';
import { ReasonDialog } from './reason-dialog';

const FILTERS = [
  { value: '', label: 'All invitations' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'ACCEPTED', label: 'Accepted' },
  { value: 'REVOKED', label: 'Revoked' },
  { value: 'SUPERSEDED', label: 'Superseded' },
];

function statusOf(inv: InvitationSummary) {
  const key = inv.status === 'PENDING' && inv.expired ? 'EXPIRED' : inv.status;
  return INVITATION_STATUS[key] ?? { label: inv.status, tone: 'neutral' as const };
}

/**
 * Invitations (`GET /invitations`, `users.manage`). Issuing and reissuing need
 * `roles.assign` as well; the API checks delegation for the invitation's roles.
 */
export function InvitationsView() {
  const { perms, csrfToken } = useSession();
  const canIssue = perms.hasOrg('roles.assign');
  const [filter, setFilter] = useState('');
  const list = useApiQuery(
    `/invitations${filter ? `?status=${filter}` : ''}`,
    invitationListResponseSchema,
  );
  const [inviting, setInviting] = useState(false);
  const [revoking, setRevoking] = useState<InvitationSummary | null>(null);
  const [reissuing, setReissuing] = useState<InvitationSummary | null>(null);
  const [reissueError, setReissueError] = useState<ApiError | null>(null);
  const [reissueMethod, setReissueMethod] = useState<IdentityVerificationMethod | ''>('');
  const [reissueMethodError, setReissueMethodError] = useState<string | null>(null);
  // B13-6: reissuing an invitation of an account linked to a Person needs protected-details
  // authority (the API enforces it; the button is hidden otherwise, re-review F3).
  const canReissueLinked = perms.hasOrg('workforce.read_protected');
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<InvitationIssuedResponse | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function closeReissue() {
    if (busy) return;
    setReissuing(null);
    setReissueError(null);
    setReissueMethod('');
    setReissueMethodError(null);
  }

  async function reissue(inv: InvitationSummary) {
    // B13-7: for an account linked to a Person, record how identity was verified first.
    if (inv.linkedToPerson && !reissueMethod) {
      setReissueMethodError('Choose how you verified the account holder’s identity.');
      return;
    }
    setReissueMethodError(null);
    setBusy(true);
    setReissueError(null);
    try {
      const res = await apiRequest(`/invitations/${inv.id}/reissue`, {
        method: 'POST',
        csrfToken,
        ...(inv.linkedToPerson && reissueMethod
          ? { body: { identityVerification: { method: reissueMethod } } }
          : {}),
        schema: invitationIssuedResponseSchema,
      });
      setReissuing(null);
      setReissueMethod('');
      setIssued(res.data);
      list.reload();
    } catch (err) {
      setReissueError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }

  const invitations = list.data?.invitations ?? [];
  return (
    <div className="space-y-6">
      <PageHeading
        title="Invitations"
        description="People invited to create an account, and what happened to each invitation."
        actions={
          canIssue ? (
            <Button
              onClick={() => setInviting(true)}
              icon={<UserPlus aria-hidden className="size-4" />}
            >
              Invite user
            </Button>
          ) : null
        }
      />

      {notice ? <Alert tone="success" title={notice} /> : null}

      <Card>
        <div className="flex flex-col gap-3 border-b border-line p-4 sm:flex-row sm:items-end sm:justify-between">
          <Select
            label="Show"
            className="sm:w-60"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            options={FILTERS}
          />
          <details className="text-sm text-ink-muted sm:max-w-md">
            <summary className="cursor-pointer font-medium text-ink">
              What do the statuses mean?
            </summary>
            <ul className="mt-2 list-disc space-y-1 pl-4">
              <li>
                <strong className="text-ink">Pending</strong>: the link can still be used.
              </li>
              <li>
                <strong className="text-ink">Expired</strong>: the link is too old. Reissue it to
                send a new link.
              </li>
              <li>
                <strong className="text-ink">Superseded</strong>: replaced by a newer link
                (reissued); the old link no longer works.
              </li>
              <li>
                <strong className="text-ink">Revoked</strong>: cancelled by an administrator or by
                deactivation.
              </li>
              <li>
                <strong className="text-ink">Accepted</strong>: the person activated their account.
              </li>
            </ul>
          </details>
        </div>

        {list.error ? (
          <div className="space-y-3 p-4">
            <ApiErrorAlert error={list.error} title="Invitations could not be loaded" />
            <Button variant="secondary" onClick={list.reload}>
              Try again
            </Button>
          </div>
        ) : !list.data ? (
          <div className="p-6">
            <Spinner label="Loading invitations" />
          </div>
        ) : invitations.length === 0 ? (
          <EmptyState
            icon={<MailPlus aria-hidden className="size-8" />}
            title={filter ? 'No invitations with this status' : 'No invitations yet'}
          >
            {canIssue && !filter ? 'Invite a user to give them access to IOK HRMS.' : null}
          </EmptyState>
        ) : (
          <ul className="divide-y divide-line" aria-busy={list.loading || undefined}>
            {invitations.map((inv) => {
              const status = statusOf(inv);
              const pending = inv.status === 'PENDING';
              return (
                <li
                  key={inv.id}
                  className="flex flex-col gap-3 px-4 py-3 lg:flex-row lg:items-center lg:gap-6"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/users/${inv.userId}`}
                        className="font-medium text-brand-700 hover:underline"
                      >
                        {inv.displayName}
                      </Link>
                      <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                      {inv.purpose === 'BOOTSTRAP_OWNER' ? (
                        <StatusBadge>First Owner setup</StatusBadge>
                      ) : null}
                    </div>
                    <p className="text-sm break-all text-ink-muted">{inv.email}</p>
                    <p className="flex flex-wrap gap-1">
                      {inv.roles.map((r) => (
                        <StatusBadge key={`${r.roleId}-${r.scopeType}`} tone="info">
                          {r.roleName}
                          {r.scopeType !== 'ORGANIZATION' ? ` · ${SCOPE_SHORT[r.scopeType]}` : ''}
                        </StatusBadge>
                      ))}
                    </p>
                  </div>
                  <div className="text-sm text-ink-muted lg:w-56">
                    <p>Sent {formatDateTime(inv.createdAt)}</p>
                    <p>
                      {inv.acceptedAt
                        ? `Accepted ${formatDateTime(inv.acceptedAt)}`
                        : inv.revokedAt
                          ? `Ended ${formatDateTime(inv.revokedAt)}`
                          : `${inv.expired ? 'Expired' : 'Expires'} ${formatDateTime(inv.expiresAt)}`}
                    </p>
                  </div>
                  {pending ? (
                    <div className="flex gap-2 lg:w-52 lg:justify-end">
                      {canIssue &&
                      inv.purpose === 'INVITE' &&
                      (!inv.linkedToPerson || canReissueLinked) ? (
                        <Button
                          variant="secondary"
                          onClick={() => setReissuing(inv)}
                          icon={<RefreshCw aria-hidden className="size-4" />}
                        >
                          Reissue
                        </Button>
                      ) : null}
                      <Button variant="ghost" onClick={() => setRevoking(inv)}>
                        Revoke
                      </Button>
                    </div>
                  ) : (
                    <div className="hidden lg:block lg:w-52" />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {canIssue ? (
        <InviteDialog open={inviting} onClose={() => setInviting(false)} onIssued={list.reload} />
      ) : null}

      <Dialog
        open={reissuing !== null}
        onClose={closeReissue}
        title="Reissue this invitation?"
        description={reissuing ? `${reissuing.displayName} · ${reissuing.email}` : undefined}
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={closeReissue}>
              Cancel
            </Button>
            <Button loading={busy} onClick={() => reissuing && void reissue(reissuing)}>
              Reissue invitation
            </Button>
          </>
        }
      >
        {reissueError ? <ApiErrorAlert error={reissueError} /> : null}
        <p className="text-sm text-ink-muted">
          A new one-time link replaces the current one, which stops working immediately. The
          invitation keeps the same roles.
        </p>
        {reissuing?.linkedToPerson ? (
          <div className="mt-4">
            <IdentityVerificationField
              value={reissueMethod}
              onChange={setReissueMethod}
              error={reissueMethodError}
            />
          </div>
        ) : null}
      </Dialog>

      {issued ? (
        <Dialog
          open
          onClose={() => setIssued(null)}
          title="Invitation reissued"
          description={`${issued.invitation.displayName} · ${issued.invitation.email}`}
          footer={<Button onClick={() => setIssued(null)}>Done</Button>}
        >
          <OneTimeLinkResult
            kind="invitation"
            delivery={issued.delivery}
            url={issued.activationUrl}
            expiresAt={issued.invitation.expiresAt}
            recipient={issued.invitation.displayName}
          />
        </Dialog>
      ) : null}

      <ReasonDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title="Revoke this invitation?"
        description={revoking ? `${revoking.displayName} · ${revoking.email}` : undefined}
        confirmLabel="Revoke invitation"
        onConfirm={async (reason) => {
          if (!revoking) return;
          await apiRequest(`/invitations/${revoking.id}/revoke`, {
            method: 'POST',
            csrfToken,
            body: { reason },
            schema: invitationSummarySchema,
          });
          setNotice(`Invitation for ${revoking.displayName} revoked`);
          setRevoking(null);
          list.reload();
        }}
      >
        <p className="text-sm text-ink-muted">
          The link stops working. You can invite the same email address again later.
        </p>
      </ReasonDialog>
    </div>
  );
}
