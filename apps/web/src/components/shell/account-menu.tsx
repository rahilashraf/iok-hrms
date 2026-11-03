'use client';

import { ChevronDown, LogOut } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { apiRequest } from '@/lib/api-client';
import { cx } from '@/lib/cx';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return (
    (parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')
  ).toUpperCase();
}

/** Account button and menu: who is signed in, and sign out. */
export function AccountMenu({
  displayName,
  email,
  csrfToken,
}: {
  displayName: string;
  email: string;
  csrfToken: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    function onClick(event: MouseEvent) {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target))
        setOpen(false);
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  async function signOut() {
    setSigningOut(true);
    try {
      await apiRequest('/auth/logout', { method: 'POST', csrfToken });
    } catch {
      // Already signed out or expired: either way the session is gone.
    }
    router.replace('/login?reason=signed-out');
    router.refresh();
  }

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 items-center gap-2 rounded-control px-2 text-sm text-ink hover:bg-canvas"
      >
        <span
          aria-hidden
          className="inline-flex size-8 items-center justify-center rounded-full bg-brand-100 text-xs font-semibold text-brand-800"
        >
          {initials(displayName)}
        </span>
        <span className="hidden max-w-40 truncate font-medium sm:inline">{displayName}</span>
        <span className="sr-only sm:hidden">Account menu for {displayName}</span>
        <ChevronDown
          aria-hidden
          className={cx('size-4 text-ink-subtle transition-transform', open && 'rotate-180')}
        />
      </button>
      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="Account"
          className="absolute right-0 z-40 mt-2 w-64 rounded-card border border-line bg-surface p-1 shadow-popover"
        >
          <div className="px-3 py-2.5">
            <p className="truncate text-sm font-semibold text-ink">{displayName}</p>
            <p className="truncate text-xs text-ink-muted">{email}</p>
          </div>
          <div className="my-1 border-t border-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => void signOut()}
            disabled={signingOut}
            className="flex min-h-11 w-full items-center gap-2 rounded-control px-3 text-left text-sm text-ink hover:bg-canvas focus-visible:bg-canvas"
          >
            <LogOut aria-hidden className="size-4 text-ink-muted" />
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      ) : null}
    </div>
  );
}
