import type { MoveFutureDutiesPreview } from '@iok/contracts';

/** Batch 3.8C (D-2): plain-language labels for the move-future-duties preview. */
export type HeldReason = MoveFutureDutiesPreview['duties'][number]['heldReasons'][number];
export type BlockerCode = MoveFutureDutiesPreview['blockers'][number]['code'];

/** Why a moved duty stays a draft (plain language; codes from the API). */
export const HELD_REASON_LABEL: Record<HeldReason, string> = {
  ORIGINAL_UNPUBLISHED: 'not published yet',
  NO_PUBLISH_PERMISSION: 'you cannot publish in the new program',
  OVERLAP_UNAUTHORIZED: 'overlaps another assignment without authorization',
  OVERLAP_DIFFERENT_LOCATIONS: 'authorized overlap at two locations needs review',
  ELIGIBILITY_BLOCKING: 'a mandatory requirement is not met',
  ELIGIBILITY_WARNING: 'an eligibility warning needs a publisher',
};

/** Why nothing can be moved, and what to do about it. */
export const BLOCKER_LABEL: Record<BlockerCode, { title: string; help: string }> = {
  SLOT_DUTY: {
    title: 'Responsibility-slot duties',
    help: 'Change their holders in the Salah timetable instead.',
  },
  COVERAGE_REQUEST: {
    title: 'Duties with coverage requests',
    help: 'Withdraw or release the coverage first, then review the move again.',
  },
  OUTSIDE_DESTINATION: {
    title: 'Duties outside the new assignment’s dates',
    help: 'Choose a later first day, or change the new assignment’s dates first.',
  },
};

/** How an eligibility requirement is enforced (as worded in the Publication Centre). */
export const ENFORCEMENT_LABEL: Record<
  MoveFutureDutiesPreview['eligibility'][number]['enforcement'],
  string
> = {
  BLOCKING: 'blocking',
  ADVISORY: 'advisory',
  UNCLASSIFIED: 'not classified',
};
