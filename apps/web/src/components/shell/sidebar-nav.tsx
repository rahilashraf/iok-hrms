'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cx } from '@/lib/cx';
import { isActive, type NavItem } from '@/lib/navigation';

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
  const main = items.filter((i) => i.href && !i.section);
  const workforce = items.filter((i) => i.href && i.section === 'workforce');
  const scheduling = items.filter((i) => i.href && i.section === 'scheduling');
  const attendance = items.filter((i) => i.href && i.section === 'attendance');
  const admin = items.filter((i) => i.href && i.section === 'admin');
  const link = (item: NavItem) => {
    const active =
      isActive(item.href ?? '/', pathname, item.exact) ||
      (item.alsoActive ?? []).some((prefix) => pathname.startsWith(prefix));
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
            active ? 'bg-brand-50 text-brand-700' : 'text-ink-muted hover:bg-canvas hover:text-ink',
            collapsed && 'justify-center px-0',
          )}
        >
          <Icon aria-hidden className="size-5 shrink-0" />
          <span className={collapsed ? 'sr-only' : undefined}>{item.label}</span>
        </Link>
      </li>
    );
  };
  const heading = (text: string) => (
    <p
      className={cx(
        'mb-2 px-3 text-xs font-medium tracking-wide text-ink-subtle uppercase',
        collapsed && 'sr-only',
      )}
    >
      {text}
    </p>
  );
  return (
    <nav aria-label="Main" className="flex flex-col gap-6">
      <ul className="space-y-1">{main.map(link)}</ul>
      {workforce.length > 0 ? (
        <div>
          {heading('Workforce')}
          <ul className="space-y-1">{workforce.map(link)}</ul>
        </div>
      ) : null}
      {scheduling.length > 0 ? (
        <div>
          {heading('Scheduling')}
          <ul className="space-y-1">{scheduling.map(link)}</ul>
        </div>
      ) : null}
      {attendance.length > 0 ? (
        <div>
          {heading('Attendance')}
          <ul className="space-y-1">{attendance.map(link)}</ul>
        </div>
      ) : null}
      {admin.length > 0 ? (
        <div>
          {heading('Administration')}
          <ul className="space-y-1">{admin.map(link)}</ul>
        </div>
      ) : null}
      {later.length > 0 ? (
        <div>
          {heading('Coming in later phases')}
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
