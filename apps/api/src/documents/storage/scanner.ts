import type { ScanStatus } from '@iok/contracts';

/**
 * Malware scanning seam (decision P30, open). No scanner is implemented in Batch 2.10: HRMS does
 * NOT scan uploads, every version records `NOT_SCANNED`, and production document routes stay
 * unavailable until a reviewed scanner is configured (P43). Nothing here claims otherwise.
 */
export interface DocumentScanner {
  /** Whether a reviewed and approved scanning service is configured. */
  readonly approved: boolean;
  /** The scan status recorded on a new version. */
  initialStatus(): ScanStatus;
}

export class NoDocumentScanner implements DocumentScanner {
  readonly approved = false;
  initialStatus(): ScanStatus {
    return 'NOT_SCANNED';
  }
}
