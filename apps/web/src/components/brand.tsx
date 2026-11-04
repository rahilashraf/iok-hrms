import { cx } from '@/lib/cx';

/**
 * TEMPORARY text-based brand treatment (decision Q8). The repository contains no official IOK
 * logo; this is deliberately a plain monogram and wordmark, not an invented logo. Replace it
 * (and the design tokens) when the official asset is provided.
 */
export function BrandMark({
  compact = false,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  return (
    // role="img" makes the accessible name valid on this element (aria-label is not allowed
    // on a plain span) and announces the brand once, not letter by letter.
    <span
      role="img"
      aria-label="IOK HRMS, Institute of Knowledge"
      className={cx('inline-flex items-center gap-2.5', className)}
    >
      <span
        aria-hidden
        className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-700 text-[13px] font-bold tracking-wide text-white"
      >
        IOK
      </span>
      {compact ? null : (
        <span aria-hidden className="leading-tight">
          <span className="block text-[15px] font-semibold text-ink">IOK HRMS</span>
          <span className="block text-xs text-ink-muted">Institute of Knowledge</span>
        </span>
      )}
    </span>
  );
}
