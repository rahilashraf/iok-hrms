/**
 * Batch 3.5 (R5.2): publishing to people without a usable account needs the
 * `UNDELIVERABLE_RECIPIENTS` acknowledgement. Most synthetic Persons have no linked account, so
 * the suites that are not about notifications add it to whatever they already acknowledge.
 * Every other warning keeps its own acknowledgement, so a test that leaves an eligibility or
 * self-prepared warning unacknowledged is refused for exactly that warning.
 */
export const UNDELIVERABLE = 'UNDELIVERABLE_RECIPIENTS';

export function ackUndeliverable<T extends Record<string, unknown>>(
  body: T,
): T & { acknowledgeWarnings: string[] } {
  const given = Array.isArray(body.acknowledgeWarnings)
    ? (body.acknowledgeWarnings as string[])
    : [];
  return {
    ...body,
    acknowledgeWarnings: given.includes(UNDELIVERABLE) ? given : [...given, UNDELIVERABLE],
  };
}
