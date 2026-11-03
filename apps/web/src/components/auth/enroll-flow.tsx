'use client';

import {
  challengeEnrollmentConfirmedResponseSchema,
  type MfaEnrollmentSetup,
  mfaEnrollmentSetupSchema,
} from '@iok/contracts';
import { ShieldCheck, Smartphone } from 'lucide-react';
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
import { CopyButton } from './copy-button';
import { QrCode } from './qr-code';
import { formatTime, useChallenge } from './use-challenge';

/**
 * First sign-in of an account that requires MFA: explain, set up an authenticator from the
 * API's one-time setup data, confirm with a code. The API then issues the session and the
 * recovery codes, which the next page shows once.
 */
export function EnrollFlow() {
  const router = useRouter();
  const challenge = useChallenge('ENROLL');
  const { setChallenge, setRecoveryCodes } = useSignIn();
  const [setup, setSetup] = useState<MfaEnrollmentSetup | null>(null);
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  if (!challenge) return <Spinner label="Returning to sign in" />;

  function challengeEnded(caught: ApiError): boolean {
    if (caught.code !== 'MFA_CHALLENGE_INVALID') return false;
    setChallenge(null);
    router.replace('/login?reason=challenge-expired');
    return true;
  }

  async function start() {
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest('/auth/mfa/challenge/enrollment', {
        method: 'POST',
        body: { challengeToken: challenge?.token },
        schema: mfaEnrollmentSetupSchema,
      });
      setSetup(res.data);
    } catch (caught) {
      if (!(caught instanceof ApiError)) throw caught;
      if (!challengeEnded(caught)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(code)) {
      setFieldError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setFieldError(null);
    setBusy(true);
    try {
      const res = await apiRequest('/auth/mfa/challenge/enrollment/confirm', {
        method: 'POST',
        body: { challengeToken: challenge?.token, code },
        schema: challengeEnrollmentConfirmedResponseSchema,
      });
      // The challenge is consumed; it is dropped with this layout's state. Clearing it here
      // would trigger the "no challenge" redirect before navigation completes.
      setSetup(null); // drop the secret from memory as soon as it is no longer needed
      setRecoveryCodes(res.data.recoveryCodes);
      router.replace('/login/recovery-codes');
    } catch (caught) {
      if (!(caught instanceof ApiError)) throw caught;
      setCode('');
      if (!challengeEnded(caught)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  const errorAlert = error ? (
    error.code === 'RATE_LIMITED' ? (
      <Alert tone="warning">{retryText(error)}</Alert>
    ) : (
      <ApiErrorAlert error={error} />
    )
  ) : null;

  if (!setup) {
    return (
      <div className="space-y-5">
        <Alert tone="info" title="Two-step verification is required for your account">
          Your role gives access to other people&rsquo;s information, so IOK HRMS requires a second
          step when you sign in. You will need an authenticator app such as Google Authenticator,
          Microsoft Authenticator or 1Password on your phone.
        </Alert>
        {errorAlert}
        <ol className="list-decimal space-y-2 pl-5 text-sm text-ink-muted marker:font-semibold marker:text-ink">
          <li className="pl-1">Add IOK HRMS to your authenticator app.</li>
          <li className="pl-1">Enter the 6-digit code it shows.</li>
          <li className="pl-1">Save your recovery codes somewhere safe.</li>
        </ol>
        <Button
          fullWidth
          loading={busy}
          onClick={() => void start()}
          icon={<Smartphone aria-hidden className="size-4" />}
        >
          Set up authenticator
        </Button>
        <p className="text-xs text-ink-subtle">Expires at {formatTime(challenge.expiresAt)}</p>
        <div className="border-t border-line pt-4 text-sm">
          <Link
            href="/login"
            className="text-ink-muted hover:text-ink hover:underline"
            onClick={() => setChallenge(null)}
          >
            Back to sign in
          </Link>
        </div>
      </div>
    );
  }

  const groupedKey = setup.secret.match(/.{1,4}/g)?.join(' ') ?? setup.secret;
  return (
    <form noValidate onSubmit={(e) => void confirm(e)} className="space-y-6">
      {errorAlert}
      <section aria-labelledby="scan-heading" className="space-y-3">
        <h2 id="scan-heading" className="text-sm font-semibold text-ink">
          1. Scan this QR code with your authenticator app
        </h2>
        <div className="flex justify-center">
          <QrCode
            value={setup.otpauthUri}
            label="QR code for adding IOK HRMS to an authenticator app"
          />
        </div>
      </section>
      <section aria-labelledby="manual-heading" className="space-y-2">
        <h2 id="manual-heading" className="text-sm font-semibold text-ink">
          Can&rsquo;t scan? Enter this setup key instead
        </h2>
        <p
          data-secret="setup-key"
          className="rounded-control border border-line bg-surface-muted px-3 py-2 font-mono text-sm break-all text-ink"
        >
          {groupedKey}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-ink-subtle">Time-based, 6 digits, 30 seconds.</p>
          <CopyButton text={setup.secret} label="Copy key" />
        </div>
      </section>
      <section aria-labelledby="code-heading" className="space-y-3">
        <h2 id="code-heading" className="text-sm font-semibold text-ink">
          2. Enter the code from the app
        </h2>
        <CodeField value={code} onChange={setCode} error={fieldError} label="6-digit code" />
      </section>
      <Button
        type="submit"
        fullWidth
        loading={busy}
        icon={<ShieldCheck aria-hidden className="size-4" />}
      >
        Confirm and continue
      </Button>
      <p className="text-xs text-ink-subtle">
        Keep this page private: anyone who sees the QR code or key could add your account to their
        app. Setup expires at {formatTime(setup.expiresAt)}
      </p>
    </form>
  );
}
