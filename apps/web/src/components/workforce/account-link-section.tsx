'use client';

import {
  type AccountLinkSuggestion,
  accountLinkSuggestionsResponseSchema,
  type LinkAccountResponse,
  linkAccountResponseSchema,
  type PersonDetail,
  unlinkAccountResponseSchema,
  userDetailSchema,
  userListResponseSchema,
} from '@iok/contracts';
import { Link2, Link2Off, Search, UserRound } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { apiRequest } from '@/lib/api-client';
import { ACCOUNT_MATCH, USER_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, queryString } from '@/lib/workforce';
import { ErrorWithReload, FormDialog, useAction } from './ui';

/**
 * The linked account (Batch 2.5 API). Everyone who can read the Person sees whether an account
 * is linked; which account only with organization-wide `users.read`. Linking and unlinking need
 * organization-wide `workforce.manage`, `users.manage` and `workforce.read_protected` (decision
 * B13-1, 2026-11-08: a link decides whose protected details an account reads, so ordinary
 * Administrators cannot link); the API also applies account control
 * (an Admin cannot link an Owner or Payroll Staff account), forbids linking one's own account
 * or Person, and checks both versions. Nothing is linked automatically: an email match is only
 * a suggestion.
 */
export function AccountLinkSection({
  person,
  onChanged,
}: {
  person: PersonDetail;
  onChanged: (text: string, tone?: 'success' | 'warning') => void;
}) {
  const { perms } = useSession();
  const canManage =
    perms.hasOrg('workforce.manage') &&
    perms.hasOrg('users.manage') &&
    perms.hasOrg('workforce.read_protected') &&
    person.status === 'ACTIVE';
  const canReadUsers = perms.hasOrg('users.read');
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const user = person.account.user;

  return (
    <Card aria-labelledby="account-heading">
      <CardHeader
        title={<span id="account-heading">Linked account</span>}
        description="The sign-in account that belongs to this person, if any."
        action={
          canManage && canReadUsers ? (
            person.account.hasAccount ? (
              user ? (
                <Button
                  variant="secondary"
                  onClick={() => setUnlinking(true)}
                  icon={<Link2Off aria-hidden className="size-4" />}
                >
                  Unlink account
                </Button>
              ) : null
            ) : (
              <Button
                variant="secondary"
                onClick={() => setLinking(true)}
                icon={<Link2 aria-hidden className="size-4" />}
              >
                Link account
              </Button>
            )
          ) : null
        }
      />
      <CardBody>
        {!person.account.hasAccount ? (
          <p className="text-sm text-ink-muted">No account linked.</p>
        ) : user ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <UserRound aria-hidden className="size-4 text-ink-subtle" />
            {canReadUsers ? (
              <Link
                href={`/users/${user.id}`}
                className="font-medium text-brand-700 hover:underline"
              >
                {user.displayName}
              </Link>
            ) : (
              <span className="font-medium text-ink">{user.displayName}</span>
            )}
            <StatusBadge tone={USER_STATUS[user.status]?.tone}>
              {USER_STATUS[user.status]?.label ?? user.status}
            </StatusBadge>
          </div>
        ) : (
          <p className="text-sm text-ink-muted">An account is linked.</p>
        )}
      </CardBody>
      {linking ? (
        <LinkDialog
          person={person}
          onClose={() => setLinking(false)}
          onLinked={(name, security) => {
            setLinking(false);
            // B13-8: every session ended; an untrusted password stopped working.
            onChanged(
              security.credentialResetRequired
                ? `${name} is now linked to this person. Their password was not set through a trusted link, so it no longer works: after verifying their identity, an Owner or HR Officer must issue them a password reset.`
                : `${name} is now linked to this person. They were signed out and must sign in again.`,
            );
          }}
        />
      ) : null}
      {unlinking && user ? (
        <UnlinkDialog
          person={person}
          userId={user.id}
          userName={user.displayName}
          onClose={() => setUnlinking(false)}
          onUnlinked={(count) => {
            setUnlinking(false);
            onChanged(
              count > 0
                ? `Account unlinked. ${count} access grant${count === 1 ? '' : 's'} that depended on this person ${count === 1 ? 'was' : 'were'} revoked.`
                : 'Account unlinked. The account itself is unchanged.',
            );
          }}
        />
      ) : null}
    </Card>
  );
}

interface Candidate {
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  readonly status: string;
  readonly matchedOn?: AccountLinkSuggestion['matchedOn'];
}

function LinkDialog({
  person,
  onClose,
  onLinked,
}: {
  person: PersonDetail;
  onClose: () => void;
  onLinked: (name: string, security: LinkAccountResponse['security']) => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const suggestions = useApiQuery(
    `/people/${person.id}/account-link/suggestions`,
    accountLinkSuggestionsResponseSchema,
  );
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const search = useApiQuery(
    submitted ? `/users${queryString({ q: submitted, pageSize: 10 })}` : null,
    userListResponseSchema,
  );
  const [chosen, setChosen] = useState<Candidate | null>(null);
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  const found: Candidate[] = (search.data?.users ?? [])
    .filter((u) => u.status !== 'DEACTIVATED')
    .map((u) => ({ userId: u.id, displayName: u.displayName, email: u.email, status: u.status }));

  function submit() {
    const errors: Record<string, string> = {};
    if (!chosen) errors.userId = 'Choose the account to link.';
    if (!reason.trim()) errors.reason = 'Enter a reason.';
    setLocal(errors);
    if (!chosen || Object.keys(errors).length > 0) return;
    void run(async () => {
      // The account's current version (link requires both expected versions).
      const account = await apiRequest(`/users/${chosen.userId}`, { schema: userDetailSchema });
      const linked = await apiRequest(`/people/${person.id}/account-link`, {
        method: 'POST',
        csrfToken,
        schema: linkAccountResponseSchema,
        body: {
          userId: chosen.userId,
          personVersion: person.version,
          userVersion: account.data.version,
          reason: reason.trim(),
        },
      });
      onLinked(chosen.displayName, linked.data.security);
    });
  }

  const errors = { ...fieldErrorsOf(error, ['userId', 'reason']), ...local };
  const option = (c: Candidate) => (
    <li key={c.userId}>
      <label className="flex cursor-pointer gap-3 rounded-control border border-line-strong p-3 text-sm has-[:checked]:border-brand-600 has-[:checked]:bg-brand-50">
        <input
          type="radio"
          name="account"
          value={c.userId}
          checked={chosen?.userId === c.userId}
          onChange={() => setChosen(c)}
          className="mt-0.5 size-4 accent-brand-600"
        />
        <span className="min-w-0">
          <span className="block font-medium text-ink">{c.displayName}</span>
          <span className="block break-all text-ink-muted">{c.email}</span>
          <span className="mt-1 flex flex-wrap gap-2">
            <StatusBadge tone={USER_STATUS[c.status]?.tone}>
              {USER_STATUS[c.status]?.label ?? c.status}
            </StatusBadge>
            {c.matchedOn ? (
              <StatusBadge tone="info">{ACCOUNT_MATCH[c.matchedOn]}</StatusBadge>
            ) : null}
          </span>
        </span>
      </label>
    </li>
  );

  return (
    <FormDialog
      open
      size="lg"
      title={`Link an account to ${person.displayName}`}
      description="Choose the person's own sign-in account. An email match is a suggestion, not proof of identity: confirm it is the same person."
      submitLabel="Link account"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <section aria-label="Suggested accounts" className="space-y-2">
        <h3 className="text-sm font-semibold text-ink">Suggested accounts</h3>
        {suggestions.error ? (
          <ErrorWithReload error={suggestions.error} />
        ) : !suggestions.data ? (
          <Spinner label="Loading suggestions" />
        ) : suggestions.data.items.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No unlinked account has the same email as this person. Search for the account below.
          </p>
        ) : (
          <ul className="space-y-2">
            {suggestions.data.items.map((s) =>
              option({
                userId: s.userId,
                displayName: s.displayName,
                email: s.email,
                status: s.status,
                matchedOn: s.matchedOn,
              }),
            )}
          </ul>
        )}
      </section>
      <section aria-label="Find an account" className="space-y-2">
        <div className="flex items-end gap-2">
          <Field
            label="Find an account"
            type="search"
            placeholder="Name or email"
            value={query}
            maxLength={100}
            className="flex-1"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                setSubmitted(query.trim());
              }
            }}
          />
          <Button
            variant="secondary"
            onClick={() => setSubmitted(query.trim())}
            icon={<Search aria-hidden className="size-4" />}
          >
            Search
          </Button>
        </div>
        {submitted && search.data ? (
          found.length === 0 ? (
            <p className="text-sm text-ink-muted">No active or invited account matches.</p>
          ) : (
            <ul className="space-y-2">{found.map(option)}</ul>
          )
        ) : null}
        {errors.userId ? <p className="text-sm text-danger-700">{errors.userId}</p> : null}
      </section>
      {chosen ? (
        <Alert tone="info">
          Linking <strong>{chosen.displayName}</strong> lets that account see this person's own
          record through My record (with its own permissions). It grants no role. The account is
          signed out everywhere. If its password was not set through a link from an Owner or HR
          Officer, that password stops working until the person recovers the account.
        </Alert>
      ) : null}
      <TextArea
        label="Reason (required)"
        hint="For example how you confirmed the identity. Recorded in the audit log."
        value={reason}
        maxLength={1000}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

function UnlinkDialog({
  person,
  userId,
  userName,
  onClose,
  onUnlinked,
}: {
  person: PersonDetail;
  userId: string;
  userName: string;
  onClose: () => void;
  onUnlinked: (revokedGrantCount: number) => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<string | null>(null);

  return (
    <FormDialog
      open
      title={`Unlink ${userName}?`}
      description="The account keeps working with its own roles; it is not deactivated. It loses access to this person's record (My record) immediately, and any access that depended on this person is revoked."
      submitLabel="Unlink account"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        if (!reason.trim()) {
          setLocal('Enter a reason.');
          return;
        }
        void run(async () => {
          const account = await apiRequest(`/users/${userId}`, { schema: userDetailSchema });
          const res = await apiRequest(`/people/${person.id}/account-link/remove`, {
            method: 'POST',
            csrfToken,
            schema: unlinkAccountResponseSchema,
            body: {
              personVersion: person.version,
              userVersion: account.data.version,
              reason: reason.trim(),
            },
          });
          onUnlinked(res.data.revokedGrantCount);
        });
      }}
    >
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={1000}
        error={local ?? fieldErrorsOf(error, ['reason']).reason ?? null}
        onChange={(e) => {
          setReason(e.target.value);
          setLocal(null);
        }}
      />
    </FormDialog>
  );
}
