import { Lock } from 'lucide-react';
import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/feedback';

/**
 * Shown when the signed-in user's permissions do not cover a page. It does not reveal what
 * the page contains or which permission is missing.
 */
export function NoAccess({ what = 'this page' }: { what?: string }) {
  return (
    <Card>
      <EmptyState
        icon={<Lock aria-hidden className="size-8" />}
        title="You don't have access to this page"
        action={
          <Link
            href="/"
            className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted"
          >
            Back to dashboard
          </Link>
        }
      >
        Your current roles do not include access to {what}. If you need it, ask an administrator of
        IOK HRMS.
      </EmptyState>
    </Card>
  );
}
