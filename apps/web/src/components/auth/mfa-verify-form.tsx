'use client';

import { authSessionResponseSchema } from '@iok/contracts';
import { KeyRound, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/feedback';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useSignIn } from '@/lib/challenge-store';
import { ApiErrorAlert, retryText } from './api-error-alert';
import { CodeField } from './code-field';
import { formatTime, useChallenge } from './use-challenge';

/** Second step of sign-in: the code from the enrolled authenticator. */
export function MfaVerifyForm() {
  const router = useRouter();
  const challenge = useChallenge('VERIFY');
  const { setChallenge } = useSignIn();
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  if (!challenge) return <Spinner label="Returning to sign in" />;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(code)) {
      setFieldError('Enter the 6-digit code.');
      return;
    }
    setFieldError(null);
    setBusy(true);
    try {
      await apiRequest('/auth/mfa/challenge/verify', {
        method: 'POST',
        body: { challengeToken: challenge?.token, code },
        schema: authSessionResponseSchema,
      });
      // The consumed challenge is dropped when the sign-in layout unmounts.
      router.replace('/');
      router.refresh();
    } catch (caught) {
      if (!(caught instanceof ApiError)) throw caught;
      setCode('');
      if (caught.code === 'MFA_CHALLENGE_INVALID') {
        setChallenge(null);
        router.replace('/login?reason=challenge-expired');
        return;
      }
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={(e) => void onSubmit(e)} className="space-y-5">
      <Alert tone="info" title="Sign-in not complete">
        Your password was accepted. Confirm it is you with your authenticator app to continue.
      </Alert>
      {error ? (
        error.code === 'RATE_LIMITED' ? (
          <Alert tone="warning">{retryText(error)}</Alert>
        ) : (
          <ApiErrorAlert error={error} title="Code not accepted" />
        )
      ) : null}
      <CodeField value={code} onChange={setCode} error={fieldError} />
      <Button
        type="submit"
        fullWidth
        loading={busy}
        icon={<ShieldCheck aria-hidden className="size-4" />}
      >
        Verify and continue
      </Button>
      <p className="text-xs text-ink-subtle">Expires at {formatTime(challenge.expiresAt)}</p>
      <div className="flex flex-col gap-2 border-t border-line pt-4 text-sm sm:flex-row sm:justify-between">
        <Link
          href="/login/recover"
          className="inline-flex items-center gap-1.5 font-medium text-brand-600 hover:underline"
        >
          <KeyRound aria-hidden className="size-4" />
          Use a recovery code
        </Link>
        <Link
          href="/login"
          className="text-ink-muted hover:text-ink hover:underline"
          onClick={() => setChallenge(null)}
        >
          Back to sign in
        </Link>
      </div>
    </form>
  );
}
