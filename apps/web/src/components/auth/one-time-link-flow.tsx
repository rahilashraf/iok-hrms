'use client';

import {
  activationPreviewResponseSchema,
  passwordResetPreviewResponseSchema,
} from '@iok/contracts';
import { CheckCircle2, LinkIcon } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner } from '@/components/ui/feedback';
import { PasswordField } from '@/components/ui/field';
import { ApiError, apiRequest } from '@/lib/api-client';
import { takeTokenFromLocation } from '@/lib/fragment-token';
import { ApiErrorAlert, retryText } from './api-error-alert';
import { formatTime } from './use-challenge';

type Kind = 'activation' | 'reset';

const CONFIG = {
  activation: {
    verify: '/activation/verify',
    complete: '/activation/complete',
    schema: activationPreviewResponseSchema,
    submit: 'Activate account',
    doneTitle: 'Your account is active',
    doneText: 'Sign in with your email address and the password you just chose.',
    doneReason: 'activated',
    invalidTitle: 'This invitation link cannot be used',
  },
  reset: {
    verify: '/password-reset/verify',
    complete: '/password-reset/complete',
    schema: passwordResetPreviewResponseSchema,
    submit: 'Set new password',
    doneTitle: 'Your password was changed',
    doneText: 'Sign in with your new password. Your other sessions were signed out.',
    doneReason: 'password-reset',
    invalidTitle: 'This reset link cannot be used',
  },
} as const;

type State =
  | { step: 'loading' }
  | { step: 'invalid'; error?: ApiError }
  | { step: 'form'; email: string; displayName?: string; expiresAt: string }
  | { step: 'done' };

/**
 * Account activation and administrator-issued password reset. The link's token is taken
 * from the URL fragment (and removed from it at once), checked with the API, then used once
 * to set the password. Neither flow signs the user in: they sign in normally afterwards.
 */
export function OneTimeLinkFlow({ kind }: { kind: Kind }) {
  const config = CONFIG[kind];
  const token = useRef<string | null>(null);
  const [state, setState] = useState<State>({ step: 'loading' });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirm?: string }>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  // Opening another link in this tab only changes the fragment (no navigation): start over.
  useEffect(() => {
    const onHashChange = () => window.location.reload();
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (token.current === null) token.current = takeTokenFromLocation() ?? '';
    if (!token.current) {
      setState({ step: 'invalid' });
      return;
    }
    const controller = new AbortController();
    apiRequest(config.verify, {
      method: 'POST',
      body: { token: token.current },
      schema: config.schema,
      signal: controller.signal,
    }).then(
      (res) =>
        setState({
          step: 'form',
          email: res.data.email,
          displayName: 'displayName' in res.data ? res.data.displayName : undefined,
          expiresAt: res.data.expiresAt,
        }),
      (caught: unknown) => {
        if (caught instanceof Error && caught.name === 'AbortError') return;
        setState({ step: 'invalid', error: caught instanceof ApiError ? caught : undefined });
      },
    );
    return () => controller.abort();
  }, [config]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const problems: typeof fieldErrors = {};
    if (password.length < 12) problems.password = 'Use at least 12 characters.';
    if (confirm !== password) problems.confirm = 'The passwords do not match.';
    setFieldErrors(problems);
    if (problems.password || problems.confirm) return;
    setBusy(true);
    try {
      await apiRequest(config.complete, {
        method: 'POST',
        body: { token: token.current, password },
      });
      token.current = null;
      setPassword('');
      setConfirm('');
      setState({ step: 'done' });
    } catch (caught) {
      if (!(caught instanceof ApiError)) throw caught;
      if (caught.code === 'INVALID_TOKEN') {
        setState({ step: 'invalid', error: caught });
      } else if (caught.code === 'VALIDATION_FAILED' && caught.fieldErrors.length > 0) {
        setFieldErrors({ password: caught.fieldErrors.map((e) => e.message).join(' ') });
      } else {
        setError(caught);
      }
    } finally {
      setBusy(false);
    }
  }

  if (state.step === 'loading') return <Spinner label="Checking your link" />;

  if (state.step === 'invalid') {
    return (
      <EmptyState
        icon={<LinkIcon aria-hidden className="size-8" />}
        title={config.invalidTitle}
        action={
          <Link href="/login" className="text-sm font-medium text-brand-600 hover:underline">
            Go to sign in
          </Link>
        }
      >
        It may have expired, already been used, or been replaced by a newer link. Ask an
        administrator to send you a new one.
        {state.error?.correlationId ? (
          <span className="mt-2 block text-xs text-ink-subtle">
            Reference: {state.error.correlationId}
          </span>
        ) : null}
      </EmptyState>
    );
  }

  if (state.step === 'done') {
    return (
      <EmptyState
        icon={<CheckCircle2 aria-hidden className="size-8 text-success-700" />}
        title={config.doneTitle}
        action={
          <Link
            href={`/login?reason=${config.doneReason}`}
            className="inline-flex min-h-11 items-center rounded-control bg-brand-600 px-4 text-sm font-medium text-white hover:bg-brand-700"
          >
            Continue to sign in
          </Link>
        }
      >
        {config.doneText}
      </EmptyState>
    );
  }

  return (
    <form noValidate onSubmit={(e) => void onSubmit(e)} className="space-y-5">
      <dl className="space-y-1.5 rounded-control border border-line bg-surface-muted px-4 py-3 text-sm">
        {state.displayName ? (
          <div className="flex justify-between gap-4">
            <dt className="text-ink-muted">Name</dt>
            <dd className="font-medium text-ink">{state.displayName}</dd>
          </div>
        ) : null}
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Account</dt>
          <dd className="font-medium text-ink">{state.email}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-ink-muted">Link expires</dt>
          <dd className="text-ink">{formatTime(state.expiresAt)}</dd>
        </div>
      </dl>
      {error ? (
        error.code === 'RATE_LIMITED' ? (
          <Alert tone="warning">{retryText(error)}</Alert>
        ) : (
          <ApiErrorAlert error={error} />
        )
      ) : null}
      <PasswordField
        label="New password"
        hint="At least 12 characters. A memorable passphrase of several words works well; avoid your name, email or common passwords."
        name="new-password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={fieldErrors.password}
        required
      />
      <PasswordField
        label="Confirm new password"
        name="confirm-password"
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        error={fieldErrors.confirm}
        required
      />
      <Button type="submit" fullWidth loading={busy}>
        {config.submit}
      </Button>
    </form>
  );
}
