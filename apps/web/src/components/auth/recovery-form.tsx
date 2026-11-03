'use client';

import { authSessionResponseSchema } from '@iok/contracts';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Spinner } from '@/components/ui/feedback';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useSignIn } from '@/lib/challenge-store';
import { ApiErrorAlert, retryText } from './api-error-alert';
import { useChallenge } from './use-challenge';

/** Second step with a one-time recovery code instead of the authenticator. */
export function RecoveryForm() {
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
    const compact = code.replace(/[\s-]/g, '');
    if (compact.length !== 16) {
      setFieldError('Enter all 16 characters of a recovery code.');
      return;
    }
    setFieldError(null);
    setBusy(true);
    try {
      await apiRequest('/auth/mfa/challenge/recover', {
        method: 'POST',
        body: { challengeToken: challenge?.token, recoveryCode: code },
        schema: authSessionResponseSchema,
      });
      // The consumed challenge is dropped when the sign-in layout unmounts.
      router.replace('/');
      router.refresh();
    } catch (caught) {
      if (!(caught instanceof ApiError)) throw caught;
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
      <Alert tone="info">
        Each recovery code works once. After signing in, consider generating new codes if you have
        used several, and set up Google Authenticator again if you lost access to it.
      </Alert>
      {error ? (
        error.code === 'RATE_LIMITED' ? (
          <Alert tone="warning">{retryText(error)}</Alert>
        ) : (
          <ApiErrorAlert error={error} title="Recovery code not accepted" />
        )
      ) : null}
      <Field
        label="Recovery code"
        hint="For example XXXX-XXXX-XXXX-XXXX. Capitals and hyphens are optional."
        name="recoveryCode"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        value={code}
        onChange={(e) => setCode(e.target.value.slice(0, 24))}
        error={fieldError}
        className="[&_input]:font-mono [&_input]:tracking-wider"
        required
      />
      <Button type="submit" fullWidth loading={busy}>
        Sign in with recovery code
      </Button>
      <div className="flex justify-between border-t border-line pt-4 text-sm">
        <Link href="/login/verify" className="font-medium text-brand-600 hover:underline">
          Use a Google Authenticator code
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
