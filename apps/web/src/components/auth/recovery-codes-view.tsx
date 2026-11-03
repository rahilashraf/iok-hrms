'use client';

import { ArrowRight, Printer } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/feedback';
import { useSignIn } from '@/lib/challenge-store';
import { CopyButton } from './copy-button';

/**
 * The newly generated recovery codes, shown exactly once (they exist only in memory and are
 * cleared on continue). The user must acknowledge storing them before continuing.
 */
export function RecoveryCodesView() {
  const router = useRouter();
  const { recoveryCodes, setRecoveryCodes, setChallenge } = useSignIn();
  const [acknowledged, setAcknowledged] = useState(false);
  const checkboxId = useId();

  useEffect(() => {
    setChallenge(null); // consumed by the enrollment that produced these codes
    if (!recoveryCodes) router.replace('/');
  }, [recoveryCodes, router, setChallenge]);
  if (!recoveryCodes) return <Spinner label="Continuing" />;

  return (
    <div className="space-y-5">
      <Alert tone="success" title="Google Authenticator added">
        Two-step verification is now on for your account.
      </Alert>
      <Alert tone="warning" title="Save your recovery codes now">
        If you lose your phone, each of these codes lets you sign in once. They will not be shown
        again. Store them in a password manager or print them and keep them somewhere safe, away
        from your phone. Never email or photograph them.
      </Alert>
      <ul
        data-secret="recovery-codes"
        aria-label="Recovery codes"
        className="grid grid-cols-1 gap-2 rounded-control border border-line bg-surface-muted p-4 font-mono text-sm text-ink min-[360px]:grid-cols-2"
      >
        {recoveryCodes.map((code) => (
          <li key={code} className="text-center tracking-wide">
            {code}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton text={recoveryCodes.join('\n')} label="Copy codes" />
        <Button
          variant="secondary"
          icon={<Printer aria-hidden className="size-4" />}
          onClick={() => window.print()}
        >
          Print
        </Button>
      </div>
      <div className="flex items-start gap-3 rounded-control border border-line p-3">
        <input
          id={checkboxId}
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          className="mt-0.5 size-5 shrink-0 accent-brand-600"
        />
        <label htmlFor={checkboxId} className="text-sm text-ink">
          I have stored my recovery codes somewhere safe. I understand they will not be shown again.
        </label>
      </div>
      <Button
        fullWidth
        disabled={!acknowledged}
        icon={<ArrowRight aria-hidden className="size-4" />}
        onClick={() => {
          setRecoveryCodes(null);
          router.replace('/');
          router.refresh();
        }}
      >
        Continue to IOK HRMS
      </Button>
    </div>
  );
}
