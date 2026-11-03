import type { ApiError } from '@/lib/api-client';
import { Alert } from '@/components/ui/alert';

/** Shows an API error with its support reference (correlation ID), never internal detail. */
export function ApiErrorAlert({ error, title }: { error: ApiError; title?: string }) {
  return (
    <Alert
      tone="danger"
      title={title}
      footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
    >
      {error.detail}
    </Alert>
  );
}

export function retryText(error: ApiError): string {
  if (!error.retryAfter) return 'Too many attempts. Please wait a few minutes and try again.';
  const minutes = Math.ceil(error.retryAfter / 60);
  return minutes <= 1
    ? 'Too many attempts. Please wait a minute and try again.'
    : `Too many attempts. Please wait about ${minutes} minutes and try again.`;
}
