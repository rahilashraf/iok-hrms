import type { ReactNode } from 'react';
import { BrandMark } from '@/components/brand';
import { SignInProvider } from '@/lib/challenge-store';

/** Centred, card-based layout for sign-in, MFA, activation and password reset. */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <SignInProvider>
      <div className="flex min-h-dvh flex-col">
        <main className="flex flex-1 flex-col items-center px-4 py-10 sm:justify-center sm:py-16">
          <div className="w-full max-w-[26rem]">
            <div className="mb-8 flex justify-center">
              <BrandMark />
            </div>
            {children}
          </div>
        </main>
        <footer className="px-4 pb-6 text-center text-xs text-ink-subtle">
          IOK Foundation · Human Resource Management System
        </footer>
      </div>
    </SignInProvider>
  );
}
