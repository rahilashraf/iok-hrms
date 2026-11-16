'use client';

import type { EffectiveAccessResponse } from '@iok/contracts';
import { ChevronRight, Menu, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BrandMark } from '@/components/brand';
import { apiRequest, authRedirectFor } from '@/lib/api-client';
import { cx } from '@/lib/cx';
import Link from 'next/link';
import { crumbsFor, NAV_ITEMS, PermissionSet } from '@/lib/navigation';
import { SessionProvider } from '@/lib/session-context';
import { NotificationBell } from '@/components/notifications/notifications';
import { AccountMenu } from './account-menu';
import { SidebarNav } from './sidebar-nav';

const COLLAPSE_KEY = 'iok.sidebar.collapsed';

// The remembered sidebar preference (display only, not sensitive) as an external store,
// so the server render and first client render agree (expanded) without an effect.
const collapseListeners = new Set<() => void>();

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSE_KEY, value ? '1' : '0');
  } catch {
    // Storage unavailable: the preference just isn't remembered.
  }
  collapseListeners.forEach((listener) => listener());
}

function subscribeCollapsed(listener: () => void): () => void {
  collapseListeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    collapseListeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function AppShell({
  user,
  csrfToken,
  access,
  children,
}: {
  user: { id: string; displayName: string; email: string };
  csrfToken: string;
  access: EffectiveAccessResponse | null;
  children: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const collapsed = useSyncExternalStore(subscribeCollapsed, readCollapsed, () => false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const items = useMemo(() => {
    const perms = new PermissionSet(access);
    return NAV_ITEMS.filter((item) => item.visible(perms));
  }, [access]);
  const crumbs = useMemo(() => crumbsFor(pathname, new PermissionSet(access)), [pathname, access]);

  function toggleCollapsed() {
    writeCollapsed(!collapsed);
  }

  // When the tab becomes visible again, confirm the session is still valid (it may have
  // expired or been revoked meanwhile) instead of showing a stale page.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== 'visible') return;
      apiRequest('/auth/me', { retry: false }).catch((error: unknown) => {
        const to = authRedirectFor(error);
        if (to) router.replace(to);
      });
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [router]);

  // Mobile drawer: focus moves in, Escape closes, focus returns to the menu button.
  useEffect(() => {
    if (!drawerOpen) return;
    const drawer = drawerRef.current;
    const menuButton = menuButtonRef.current;
    drawer?.querySelector<HTMLElement>('a, button')?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setDrawerOpen(false);
      if (event.key === 'Tab' && drawer) {
        const focusable = [
          ...drawer.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'),
        ];
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      menuButton?.focus();
    };
  }, [drawerOpen]);

  return (
    <div className="relative min-h-dvh">
      {/* The sidebar's column, full document height (the sidebar itself is fixed). */}
      <div
        aria-hidden
        className={cx(
          'pointer-events-none absolute inset-y-0 left-0 hidden border-r border-line bg-surface lg:block',
          collapsed ? 'w-[4.5rem]' : 'w-64',
        )}
      />
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-control focus:bg-surface focus:px-4 focus:py-2 focus:shadow-popover"
      >
        Skip to main content
      </a>

      {/* Desktop sidebar */}
      <aside
        aria-label="Sidebar"
        className={cx(
          'fixed inset-y-0 left-0 z-30 hidden flex-col border-r border-line bg-surface transition-[width] duration-200 lg:flex',
          collapsed ? 'w-[4.5rem]' : 'w-64',
        )}
      >
        <div
          className={cx(
            'flex h-16 items-center border-b border-line',
            collapsed ? 'justify-center' : 'px-4',
          )}
        >
          <BrandMark compact={collapsed} />
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-4">
          <SidebarNav items={items} collapsed={collapsed} />
        </div>
        <div className="border-t border-line p-3">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            className={cx(
              'flex min-h-10 w-full items-center gap-3 rounded-control px-3 text-sm text-ink-muted hover:bg-canvas hover:text-ink',
              collapsed && 'justify-center px-0',
            )}
          >
            {collapsed ? (
              <PanelLeftOpen aria-hidden className="size-5" />
            ) : (
              <PanelLeftClose aria-hidden className="size-5" />
            )}
            <span className={collapsed ? 'sr-only' : undefined}>Collapse</span>
          </button>
        </div>
      </aside>

      {/* Mobile drawer */}
      {drawerOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            aria-hidden
            className="absolute inset-0 bg-ink/40"
            onClick={() => setDrawerOpen(false)}
          />
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
            className="absolute inset-y-0 left-0 flex w-[min(20rem,85vw)] flex-col bg-surface shadow-popover"
          >
            <div className="flex h-16 items-center justify-between border-b border-line px-4">
              <BrandMark />
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation"
                className="inline-flex size-11 items-center justify-center rounded-control text-ink-muted hover:bg-canvas"
              >
                <X aria-hidden className="size-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-3 py-4">
              <SidebarNav items={items} onNavigate={() => setDrawerOpen(false)} />
            </div>
          </div>
        </div>
      ) : null}

      <div
        className={cx(
          'flex min-h-dvh flex-col transition-[padding] duration-200',
          collapsed ? 'lg:pl-[4.5rem]' : 'lg:pl-64',
        )}
      >
        <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-line bg-surface/95 px-4 backdrop-blur sm:px-6">
          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
            className="-ml-2 inline-flex size-11 items-center justify-center rounded-control text-ink-muted hover:bg-canvas lg:hidden"
          >
            <Menu aria-hidden className="size-5" />
          </button>
          <BrandMark compact className="lg:hidden" />
          <nav aria-label="Breadcrumb" className="min-w-0 flex-1">
            <ol className="flex items-center gap-1.5 text-sm">
              <li className="hidden text-ink-subtle sm:block">IOK HRMS</li>
              <li aria-hidden className="hidden text-ink-subtle sm:block">
                <ChevronRight className="size-4" />
              </li>
              {crumbs.map((crumb, index) => (
                <li
                  key={crumb.label}
                  // Small screens show only the current page; the drawer handles navigation.
                  className={cx(
                    'min-w-0 items-center gap-1.5',
                    index < crumbs.length - 1 ? 'hidden sm:flex' : 'flex',
                  )}
                >
                  {index > 0 ? (
                    <ChevronRight
                      aria-hidden
                      className="hidden size-4 shrink-0 text-ink-subtle sm:block"
                    />
                  ) : null}
                  {crumb.href ? (
                    <Link
                      href={crumb.href}
                      className="truncate text-ink-muted hover:text-ink hover:underline"
                    >
                      {crumb.label}
                    </Link>
                  ) : (
                    <span aria-current="page" className="truncate font-medium text-ink">
                      {crumb.label}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
          <NotificationBell csrfToken={csrfToken} />
          <AccountMenu displayName={user.displayName} email={user.email} csrfToken={csrfToken} />
        </header>
        <main
          id="main"
          className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8"
        >
          <SessionProvider userId={user.id} csrfToken={csrfToken} access={access}>
            {children}
          </SessionProvider>
        </main>
      </div>
    </div>
  );
}
