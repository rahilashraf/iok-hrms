'use client';

import { mfaChallengeResponseSchema } from '@iok/contracts';
import { LogIn } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field, PasswordField } from '@/components/ui/field';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useSignIn } from '@/lib/challenge-store';
import { ApiErrorAlert, retryText } from './api-error-alert';

const NOTICES: Record<string, { tone: 'info' | 'warning'; text: string }> = {
  expired: { tone: 'warning', text: 'Your session has ended. Please sign in again.' },
  mfa: {
    tone: 'warning',
    text: 'Your account now requires additional verification. Sign in again to continue.',
  },
  'signed-out': { tone: 'info', text: 'You have been signed out.' },
  'challenge-expired': {
    tone: 'warning',
    text: 'That sign-in step expired. Please sign in again.',
  },
  activated: { tone: 'info', text: 'Your account is active. Sign in with your new password.' },
  'password-reset': {
    tone: 'info',
    text: 'Your password was changed. Sign in with your new password.',
  },
};

export function LoginForm({ reason }: { reason?: string }) {
  const router = useRouter();
  const { setChallenge, setRecoveryCodes } = useSignIn();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const notice = reason ? NOTICES[reason] : undefined;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problems: typeof fieldErrors = {};
    if (!email.trim()) problems.email = 'Enter your email address.';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      problems.email = 'Enter a valid email address.';
    if (!password) problems.password = 'Enter your password.';
    setFieldErrors(problems);
    setError(null);
    if (problems.email || problems.password) return;

    setBusy(true);
    try {
      const res = await apiRequest('/auth/login', {
        method: 'POST',
        body: { email: email.trim(), password },
      });
      setRecoveryCodes(null);
      if (res.status === 202) {
        const { mfaChallenge } = mfaChallengeResponseSchema.parse(res.data);
        setChallenge(mfaChallenge);
        router.push(mfaChallenge.purpose === 'ENROLL' ? '/login/enroll' : '/login/verify');
        return;
      }
      setChallenge(null);
      router.replace('/');
      router.refresh();
    } catch (caught) {
      setPassword('');
      setError(caught instanceof ApiError ? caught : null);
      if (!(caught instanceof ApiError)) throw caught;
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={(e) => void onSubmit(e)} className="space-y-5">
      {notice && !error ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {error ? (
        error.code === 'RATE_LIMITED' ? (
          <Alert tone="warning">{retryText(error)}</Alert>
        ) : error.code === 'INVALID_CREDENTIALS' ? (
          <Alert tone="danger" title="Sign-in failed">
            The email or password is incorrect, or the account is temporarily locked after too many
            attempts. Check your details and try again in a few minutes.
          </Alert>
        ) : (
          <ApiErrorAlert error={error} />
        )
      ) : null}
      <Field
        label="Email address"
        type="email"
        name="email"
        autoComplete="username"
        inputMode="email"
        autoCapitalize="none"
        spellCheck={false}
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={fieldErrors.email}
        required
      />
      <PasswordField
        label="Password"
        name="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={fieldErrors.password}
        required
      />
      <Button
        type="submit"
        fullWidth
        loading={busy}
        icon={<LogIn aria-hidden className="size-4" />}
      >
        Sign in
      </Button>
    </form>
  );
}
