/**
 * Batch 3.6 (G7): `POST /schedules/publications` requires the `previewToken` of the preview the
 * publisher reviewed. The suites written before G7 publish "whatever is pending now"; their
 * helpers now fetch the preview immediately before publishing and send its token, which is
 * exactly what an interactive publisher does. A test that sets `previewToken` itself keeps it.
 *
 * P38C-L2 follow-up: a refused preview fails the test loudly with its status and code. Nothing is
 * substituted silently, so a preview refused by the per-user preview limit (`429 RATE_LIMITED`)
 * can never turn a publication race into a quiet stale-token refusal. A test that publishes
 * after a preview it expects to be refused (no access, an invalid range) says so with
 * `expectRefusal`: only those statuses are replaced by {@link UNMATCHED_PREVIEW_TOKEN}, so that
 * the publication's own refusal (checked before the token) is the one the test observes. A 429
 * is never accepted there.
 */
export const UNMATCHED_PREVIEW_TOKEN = `pp1.${'A'.repeat(43)}`;

interface Caller<A> {
  call(actor: A, method: 'get', path: string): Promise<{ status: number; body: unknown }>;
}

export interface PreviewTokenOptions {
  /**
   * Preview refusals the test expects (for example `[403]`); each gives the unmatched token.
   * Any other refusal, and every `429`, throws.
   */
  readonly expectRefusal?: readonly number[];
}

/** Thrown when a publication preview the test relied on was refused. */
export class PreviewRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(
      `publication preview refused: ${status} ${code ?? '(no code)'}; a test that expects this ` +
        'refusal must say so with expectRefusal',
    );
  }
}

export async function previewTokenFor<A>(
  s: Caller<A>,
  actor: A,
  scope: { programId: unknown; from: unknown; to: unknown },
  options: PreviewTokenOptions = {},
): Promise<string> {
  const q = new URLSearchParams({
    programId: String(scope.programId),
    from: String(scope.from),
    to: String(scope.to),
  });
  const res = await s.call(actor, 'get', `/schedules/publications/preview?${q.toString()}`);
  const body = res.body as { previewToken?: unknown; code?: unknown } | null;
  if (res.status === 200 && typeof body?.previewToken === 'string') return body.previewToken;
  if (res.status !== 429 && res.status !== 200 && options.expectRefusal?.includes(res.status)) {
    return UNMATCHED_PREVIEW_TOKEN;
  }
  throw new PreviewRefused(res.status, typeof body?.code === 'string' ? body.code : null);
}

/** The body with the token of a preview taken now (unless the body already carries one). */
export async function withPreviewToken<A, T extends Record<string, unknown>>(
  s: Caller<A>,
  actor: A,
  body: T,
  options: PreviewTokenOptions = {},
): Promise<T & { previewToken: string }> {
  if (typeof body.previewToken === 'string') return body as T & { previewToken: string };
  return {
    ...body,
    previewToken: await previewTokenFor(
      s,
      actor,
      { programId: body.programId, from: body.from, to: body.to },
      options,
    ),
  };
}

/**
 * P38C-L2 follow-up: the reviews before a publication race. Each publisher's preview is taken
 * one after another (never two of one user at once, which the per-user preview limit refuses),
 * exactly as interactive publishers review before they publish; only the publications race.
 * Returns each publication body with its reviewed token, and every preview status so that the
 * test can assert that none was refused.
 */
export async function reviewInSequence<A, T extends Record<string, unknown>>(
  s: Caller<A>,
  reviews: readonly { actor: A; body: T }[],
): Promise<{
  reviewed: { actor: A; body: T & { previewToken: string } }[];
  statuses: number[];
}> {
  const reviewed: { actor: A; body: T & { previewToken: string } }[] = [];
  const statuses: number[] = [];
  for (const { actor, body } of reviews) {
    const q = new URLSearchParams({
      programId: String(body.programId),
      from: String(body.from),
      to: String(body.to),
    });
    const res = await s.call(actor, 'get', `/schedules/publications/preview?${q.toString()}`);
    statuses.push(res.status);
    const parsed = res.body as { previewToken?: unknown; code?: unknown } | null;
    if (res.status !== 200 || typeof parsed?.previewToken !== 'string') {
      throw new PreviewRefused(res.status, typeof parsed?.code === 'string' ? parsed.code : null);
    }
    reviewed.push({ actor, body: { ...body, previewToken: parsed.previewToken } });
  }
  return { reviewed, statuses };
}
