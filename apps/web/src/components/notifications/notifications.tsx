'use client';

import {
  NOTIFICATION_ROUTES,
  type Notification,
  type NotificationListResponse,
  notificationListResponseSchema,
  notificationSchema,
  readAllNotificationsResponseSchema,
} from '@iok/contracts';
import { Bell } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner } from '@/components/ui/feedback';
import { ErrorWithReload, useAction } from '@/components/workforce/ui';
import { type ApiError, apiRequest, authRedirectFor } from '@/lib/api-client';
import { cx } from '@/lib/cx';
import { formatDateTime } from '@/lib/format';
import { NOTIFICATION_TITLE, notificationHref, notificationText } from '@/lib/notifications';
import { useSession } from '@/lib/session-context';
import { toApiError } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';

/**
 * Notifications (Batch 3.5 API; brief §10, P37-8). Addressed to the account's linked Person at
 * read time; the state lives in the component only (no global cache), so signing out or a new
 * link starts empty. A `404` means no linked Person: nothing is shown.
 */

async function markRead(id: string, csrfToken: string | null): Promise<Notification> {
  const res = await apiRequest(NOTIFICATION_ROUTES.read(id), {
    method: 'POST',
    csrfToken,
    schema: notificationSchema,
  });
  return res.data;
}

function NotificationItem({
  n,
  onOpen,
  compact = false,
}: {
  n: Notification;
  onOpen: (n: Notification) => void;
  compact?: boolean;
}) {
  const unread = n.readAt === null;
  return (
    <Link
      href={notificationHref(n)}
      onClick={() => onOpen(n)}
      className={cx(
        'block rounded-control px-3 py-2 text-left hover:bg-canvas focus-visible:outline-2 focus-visible:outline-brand-600',
        compact ? 'text-sm' : '',
      )}
    >
      <span className="flex items-start gap-2">
        <span
          aria-hidden
          className={cx(
            'mt-1.5 size-2 shrink-0 rounded-full',
            unread ? 'bg-brand-600' : 'bg-transparent',
          )}
        />
        <span className="min-w-0">
          <span className={cx('block text-ink', unread ? 'font-semibold' : 'font-medium')}>
            {unread ? <span className="sr-only">Unread: </span> : null}
            {NOTIFICATION_TITLE[n.kind]}
          </span>
          <span className="block text-ink-muted [overflow-wrap:anywhere]">
            {notificationText(n)}
          </span>
          <span className="block text-xs text-ink-subtle">{formatDateTime(n.createdAt)}</span>
        </span>
      </span>
    </Link>
  );
}

/** The header bell: loads on mount, when the tab becomes visible and when opened (no polling). */
export function NotificationBell({ csrfToken }: { csrfToken: string }) {
  const router = useRouter();
  const [data, setData] = useState<NotificationListResponse | null>(null);
  const [hidden, setHidden] = useState(false);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    apiRequest(`${NOTIFICATION_ROUTES.list}${queryString({ limit: 8 })}`, {
      schema: notificationListResponseSchema,
      retry: false,
    })
      .then((res) => {
        setData(res.data);
        setHidden(false);
      })
      .catch((err: unknown) => {
        const to = authRedirectFor(err);
        if (to) {
          router.replace(to);
          return;
        }
        // 404: no linked Person (no inbox); 403 and others: no bell.
        setHidden(true);
      });
  }, [router]);

  useEffect(() => {
    // The first load happens in a callback (no synchronous state update in the effect).
    const timer = window.setTimeout(load, 0);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    panel?.querySelector<HTMLElement>('a, button')?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    function onClick(e: MouseEvent) {
      if (
        panel &&
        !panel.contains(e.target as Node) &&
        !buttonRef.current?.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  if (hidden || !data) return null;
  const unread = data.unreadCount;

  const openItem = (n: Notification) => {
    setOpen(false);
    if (n.readAt === null) {
      void markRead(n.id, csrfToken)
        .then(() => load())
        .catch(() => undefined);
    }
  };

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        onClick={() => {
          if (!open) load();
          setOpen(!open);
        }}
        className="relative inline-flex size-11 items-center justify-center rounded-control text-ink-muted hover:bg-canvas hover:text-ink"
      >
        <Bell aria-hidden className="size-5" />
        {unread > 0 ? (
          <span
            aria-hidden
            className="absolute top-1.5 right-1.5 min-w-4 rounded-full bg-danger-600 px-1 text-center text-[10px] leading-4 font-semibold text-white"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          role="region"
          aria-label="Recent notifications"
          className="fixed inset-x-4 top-16 z-30 rounded-card border border-line bg-surface p-2 shadow-popover sm:absolute sm:inset-x-auto sm:top-auto sm:right-0 sm:mt-2 sm:w-[22rem]"
        >
          <div className="flex items-center justify-between px-2 py-1">
            <p className="text-sm font-semibold text-ink">Notifications</p>
            {unread > 0 ? (
              <button
                type="button"
                className="min-h-8 rounded-control px-2 text-sm text-brand-700 hover:bg-canvas"
                onClick={() => {
                  void apiRequest(NOTIFICATION_ROUTES.readAll, {
                    method: 'POST',
                    csrfToken,
                    schema: readAllNotificationsResponseSchema,
                  })
                    .then(() => load())
                    .catch(() => undefined);
                }}
              >
                Mark all as read
              </button>
            ) : null}
          </div>
          {data.items.length === 0 ? (
            <p className="px-3 py-4 text-sm text-ink-muted">No notifications yet.</p>
          ) : (
            <ul className="max-h-96 space-y-1 overflow-y-auto">
              {data.items.map((n) => (
                <li key={n.id}>
                  <NotificationItem n={n} onOpen={openItem} compact />
                </li>
              ))}
            </ul>
          )}
          <div className="border-t border-line px-2 pt-2">
            <Link
              href="/notifications"
              onClick={() => setOpen(false)}
              className="inline-flex min-h-8 items-center text-sm text-brand-700 underline-offset-2 hover:underline"
            >
              See all notifications
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The Notification Centre page: all, or unread only; load more; mark one or all as read. */
export function NotificationCentre() {
  const router = useRouter();
  const { csrfToken } = useSession();
  const { busy, error: actionError, run } = useAction();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [items, setItems] = useState<Notification[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const [error, setError] = useState<ApiError | null>(null);
  const [notLinked, setNotLinked] = useState(false);
  const [status, setStatus] = useState('');
  const [nonce, setNonce] = useState(0);

  const fetchPage = useCallback(
    async (cursor: string | null) => {
      const res = await apiRequest(
        `${NOTIFICATION_ROUTES.list}${queryString({
          limit: 20,
          ...(unreadOnly ? { unread: 'true' } : {}),
          ...(cursor ? { cursor } : {}),
        })}`,
        { schema: notificationListResponseSchema },
      );
      return res.data;
    },
    [unreadOnly],
  );

  useEffect(() => {
    let cancelled = false;
    fetchPage(null)
      .then((data) => {
        if (cancelled) return;
        setItems(data.items);
        setNext(data.nextCursor);
        setUnread(data.unreadCount);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const to = authRedirectFor(err);
        if (to) router.replace(to);
        else {
          const e = toApiError(err);
          if (e.code === 'NOT_FOUND') setNotLinked(true);
          else setError(e);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fetchPage, nonce, router]);

  if (notLinked) {
    return (
      <div className="space-y-5">
        <PageHeading title="Notifications" />
        <Alert tone="info" title="No personal inbox">
          Your account is not linked to a person record, so you have no schedule notifications.
        </Alert>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeading
        title="Notifications"
        description="Updates about your own published schedule. They appear here only; nothing is emailed."
      />
      <p role="status" aria-live="polite" className="sr-only">
        {status}
      </p>
      {actionError ? <ErrorWithReload error={actionError} /> : null}
      <Card>
        <CardHeader
          title={`${unread} unread`}
          action={
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                aria-pressed={unreadOnly}
                onClick={() => {
                  setItems(null);
                  setUnreadOnly(!unreadOnly);
                }}
              >
                {unreadOnly ? 'Show all' : 'Show unread only'}
              </Button>
              <Button
                variant="secondary"
                disabled={unread === 0}
                loading={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await apiRequest(NOTIFICATION_ROUTES.readAll, {
                      method: 'POST',
                      csrfToken,
                      schema: readAllNotificationsResponseSchema,
                    });
                    setStatus(`${res.data.marked} marked as read.`);
                    setNonce((n) => n + 1);
                  })
                }
              >
                Mark all as read
              </Button>
            </div>
          }
        />
        {error ? (
          <CardBody>
            <ErrorWithReload error={error} onReload={() => setNonce((n) => n + 1)} />
          </CardBody>
        ) : !items ? (
          <CardBody>
            <Spinner label="Loading notifications" />
          </CardBody>
        ) : items.length === 0 ? (
          <EmptyState title={unreadOnly ? 'Nothing unread' : 'No notifications yet'}>
            When your published schedule changes, you will see it here.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((n) => (
              <li key={n.id} className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <NotificationItem
                    n={n}
                    onOpen={(x) => {
                      if (x.readAt === null) void markRead(x.id, csrfToken).catch(() => undefined);
                    }}
                  />
                </div>
                {n.readAt === null ? (
                  <Button
                    variant="ghost"
                    className="min-h-9 px-3"
                    aria-label={`Mark as read: ${NOTIFICATION_TITLE[n.kind]}, ${formatDateTime(n.createdAt)}`}
                    onClick={() =>
                      void run(async () => {
                        const updated = await markRead(n.id, csrfToken);
                        setItems((prev) => (prev ?? []).map((x) => (x.id === n.id ? updated : x)));
                        setUnread((u) => Math.max(0, u - 1));
                        setStatus('Marked as read.');
                      })
                    }
                  >
                    Mark as read
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {next ? (
          <CardBody>
            <Button
              variant="secondary"
              loading={busy}
              onClick={() =>
                void run(async () => {
                  const data = await fetchPage(next);
                  setItems((prev) => [...(prev ?? []), ...data.items]);
                  setNext(data.nextCursor);
                })
              }
            >
              Load more
            </Button>
          </CardBody>
        ) : null}
      </Card>
    </div>
  );
}
