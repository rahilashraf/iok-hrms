'use client';

import type { DeliveryResult } from '@iok/contracts';
import { CopyButton } from '@/components/auth/copy-button';
import { Alert } from '@/components/ui/alert';
import { formatDateTime } from '@/lib/format';

/**
 * The result of issuing a one-time link (invitation or password reset). The link exists
 * only in this component's props, from the API response that created it: it is never stored,
 * logged or retrievable again. With MANUAL delivery nothing was sent, and we say so.
 */
export function OneTimeLinkResult({
  kind,
  delivery,
  url,
  expiresAt,
  recipient,
}: {
  kind: 'invitation' | 'reset';
  delivery: DeliveryResult;
  url?: string;
  expiresAt: string;
  recipient: string;
}) {
  const what = kind === 'invitation' ? 'activation link' : 'password-reset link';
  if (delivery.channel === 'MANUAL' && url) {
    return (
      <div className="space-y-3">
        <Alert tone="warning" title="No email has been sent">
          Share this {what} privately with {recipient} yourself, for example in person or by a
          trusted direct message. Anyone with the link can use it once. It will not be shown again
          after you close this window.
        </Alert>
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-ink">One-time {what}</p>
          <p
            data-secret="one-time-link"
            className="rounded-control border border-line bg-surface-muted px-3 py-2 font-mono text-xs break-all text-ink"
          >
            {url}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink-subtle">Expires {formatDateTime(expiresAt)}</p>
            <CopyButton text={url} label="Copy link" />
          </div>
        </div>
      </div>
    );
  }
  if (delivery.channel === 'DEV_MAILBOX') {
    return (
      <Alert tone={delivery.delivered ? 'info' : 'warning'} title="Development mailbox">
        {delivery.delivered
          ? `The ${what} for ${recipient} was written to the local development mailbox. No email was sent.`
          : `The ${what} could not be written to the development mailbox. No email was sent.`}
      </Alert>
    );
  }
  if (delivery.channel === 'EMAIL' && delivery.delivered) {
    return (
      <Alert tone="success" title="Email sent">
        The {what} was emailed to {recipient}.
      </Alert>
    );
  }
  return (
    <Alert tone="warning" title="Not delivered">
      The {what} was created, but it was not delivered and no link was returned. Issue it again to
      get a new link.
    </Alert>
  );
}
