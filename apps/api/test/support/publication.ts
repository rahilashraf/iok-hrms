/**
 * Batch 3.6 (G7): `POST /schedules/publications` requires the `previewToken` of the preview the
 * publisher reviewed. The suites written before G7 publish "whatever is pending now"; their
 * helpers now fetch the preview immediately before publishing and send its token, which is
 * exactly what an interactive publisher does. A test that sets `previewToken` itself keeps it.
 *
 * When the preview is refused (no access, an invalid range), a well-formed token that matches
 * nothing is sent instead, so the publication's own refusal (checked before the token) is the
 * one the test observes.
 */
export const UNMATCHED_PREVIEW_TOKEN = `pp1.${'A'.repeat(43)}`;

interface Caller<A> {
  call(actor: A, method: 'get', path: string): Promise<{ status: number; body: unknown }>;
}

export async function previewTokenFor<A>(
  s: Caller<A>,
  actor: A,
  scope: { programId: unknown; from: unknown; to: unknown },
): Promise<string> {
  const q = new URLSearchParams({
    programId: String(scope.programId),
    from: String(scope.from),
    to: String(scope.to),
  });
  const res = await s.call(actor, 'get', `/schedules/publications/preview?${q.toString()}`);
  const token = (res.body as { previewToken?: unknown } | null)?.previewToken;
  return res.status === 200 && typeof token === 'string' ? token : UNMATCHED_PREVIEW_TOKEN;
}

/** The body with the token of a preview taken now (unless the body already carries one). */
export async function withPreviewToken<A, T extends Record<string, unknown>>(
  s: Caller<A>,
  actor: A,
  body: T,
): Promise<T & { previewToken: string }> {
  if (typeof body.previewToken === 'string') return body as T & { previewToken: string };
  return {
    ...body,
    previewToken: await previewTokenFor(s, actor, {
      programId: body.programId,
      from: body.from,
      to: body.to,
    }),
  };
}
