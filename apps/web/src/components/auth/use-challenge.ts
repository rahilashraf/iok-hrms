'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { type MfaChallenge, useSignIn } from '@/lib/challenge-store';

/**
 * The pending challenge of the given purpose. Without one (page reloaded, opened directly,
 * or already used) the user is sent back to sign in: challenges live in memory only.
 */
export function useChallenge(purpose: MfaChallenge['purpose']): MfaChallenge | null {
  const router = useRouter();
  const { challenge } = useSignIn();
  const valid = challenge !== null && challenge.purpose === purpose;
  useEffect(() => {
    if (!valid) router.replace('/login?reason=challenge-expired');
  }, [valid, router]);
  return valid ? challenge : null;
}

export { formatTime } from '@/lib/format';
