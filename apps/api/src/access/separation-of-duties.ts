import { AppException } from '../common/errors/app-exception.js';

/**
 * Separation of duties for approvals (spec §5: no self approval; Payroll Staff may propose
 * but never approve their own compensation proposals).
 *
 * Holding an `*.approve` permission is necessary but never sufficient: every approval
 * service must also call this with the user who created, proposed or prepared the subject.
 * Applies to every role, Owners included, and therefore also to users holding several roles
 * whose combined permissions would otherwise allow proposing and approving the same change.
 */
export function assertNotSelfApproval(input: {
  readonly approverUserId: string;
  /** Users who proposed, prepared or are the subject of the item being approved. */
  readonly involvedUserIds: readonly (string | null | undefined)[];
}): void {
  if (
    input.involvedUserIds.some(
      (id) => id !== null && id !== undefined && id === input.approverUserId,
    )
  ) {
    throw new AppException('FORBIDDEN', {
      detail: 'You cannot approve an item you proposed, prepared or are the subject of.',
    });
  }
}
