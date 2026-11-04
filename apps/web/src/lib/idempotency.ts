'use client';

import { useState } from 'react';

/** JSON with object keys sorted, so the same payload always compares equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : inner,
  );
}

/**
 * One logical create operation's `Idempotency-Key`. The same key is returned while the
 * payload is unchanged (a retry of the same operation after a network failure, so the API
 * replays instead of creating a duplicate); a changed payload is a new operation with a new
 * key. Call `reset()` after success. Held in memory only, never stored.
 */
export class IdempotentOperation {
  private key: string | null = null;
  private payload: string | null = null;

  constructor(private readonly newKey: () => string = () => crypto.randomUUID()) {}

  keyFor(payload: unknown): string {
    const json = canonical(payload);
    if (this.key === null || this.payload !== json) {
      this.key = this.newKey();
      this.payload = json;
    }
    return this.key;
  }

  reset(): void {
    this.key = null;
    this.payload = null;
  }
}

/** A stable {@link IdempotentOperation} for a component (one per create form). */
export function useIdempotentOperation(): IdempotentOperation {
  const [operation] = useState(() => new IdempotentOperation());
  return operation;
}
