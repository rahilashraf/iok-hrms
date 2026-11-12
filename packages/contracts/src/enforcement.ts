import { z } from 'zod';

/**
 * Batch 3.4A (R11.2, S34): how scheduling treats a requirement the holder does not meet.
 * `UNCLASSIFIED` exists only for requirements created before the 3.4A migration (treated as
 * blocking, with an explained reason, once enforcement is active); the API never accepts it.
 */
export const REQUIREMENT_ENFORCEMENTS = ['UNCLASSIFIED', 'BLOCKING', 'ADVISORY'] as const;
export const requirementEnforcementSchema = z.enum(REQUIREMENT_ENFORCEMENTS);
export type RequirementEnforcement = z.infer<typeof requirementEnforcementSchema>;
export const CLASSIFIED_ENFORCEMENTS = ['BLOCKING', 'ADVISORY'] as const;
export const classifiedEnforcementSchema = z.enum(CLASSIFIED_ENFORCEMENTS);
