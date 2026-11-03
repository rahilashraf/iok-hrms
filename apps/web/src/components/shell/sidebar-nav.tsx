'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cx } from '@/lib/cx';
import type { NavItem } from '@/lib/navigation';

/** Navigation list. Unbuilt modules are disabled items (not links) labelled with their phase. */
export function SidebarNav({
  items,
  collapsed = false,
  onNavigate,
}: {
  items: readonly NavItem[];
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const later = items.filter((i) => !i.href);
  const current = items.filter((i) => i.href);
  return (
    <nav aria-label="Main" className="flex flex-col gap-6">
      <ul className="space-y-1">
        {current.map((item) => {
          const active = pathname === item.href;
          const Icon = item.icon;
          return (
            <li key={item.key}>
              <Link
                href={item.href ?? '/'}
                onClick={onNavigate}
                aria-current={active ? 'page' : undefined}
                title={collapsed ? item.label : undefined}
                className={cx(
                  'flex min-h-11 items-center gap-3 rounded-control px-3 text-sm font-medium transition-colors',
                  active
                    ? 'bg-brand-50 text-brand-700'
                    : 'text-ink-muted hover:bg-canvas hover:text-ink',
                  collapsed && 'justify-center px-0',
                )}
              >
                <Icon aria-hidden className="size-5 shrink-0" />
                <span className={collapsed ? 'sr-only' : undefined}>{item.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
      {later.length > 0 ? (
        <div>
          <p
            className={cx(
              'mb-2 px-3 text-xs font-medium tracking-wide text-ink-subtle uppercase',
              collapsed && 'sr-only',
            )}
          >
            Coming in later phases
          </p>
          <ul className="space-y-1">
            {later.map((item) => {
              const Icon = item.icon;
              return (
                <li key={item.key}>
                  <span
                    aria-disabled="true"
                    title={`${item.label}: coming in ${item.arrives}`}
                    className={cx(
                      'flex min-h-10 cursor-not-allowed items-center gap-3 rounded-control px-3 text-sm text-ink-subtle/80',
                      collapsed && 'justify-center px-0',
                    )}
                  >
                    <Icon aria-hidden className="size-5 shrink-0 opacity-70" />
                    <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate'}>
                      {item.label}
                      <span className="sr-only"> (coming in {item.arrives})</span>
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </nav>
  );
}
