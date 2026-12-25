import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '@/lib/cx';

type Tone = 'info' | 'success' | 'warning' | 'danger';

const TONES: Record<Tone, { box: string; icon: typeof Info }> = {
  info: { box: 'bg-info-50 text-info-700 border-info-700/20', icon: Info },
  success: { box: 'bg-success-50 text-success-700 border-success-700/20', icon: CheckCircle2 },
  warning: { box: 'bg-warning-50 text-warning-700 border-warning-700/20', icon: AlertTriangle },
  danger: { box: 'bg-danger-50 text-danger-700 border-danger-700/20', icon: XCircle },
};

/**
 * Inline message. Errors use role="alert" so screen readers announce them immediately;
 * other tones use role="status".
 */
export function Alert({
  tone = 'info',
  title,
  children,
  footer,
}: {
  tone?: Tone;
  title?: ReactNode;
  children?: ReactNode;
  /** Small print, e.g. a support reference. */
  footer?: ReactNode;
}) {
  const { box, icon: Icon } = TONES[tone];
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cx('flex gap-3 rounded-control border px-4 py-3 text-sm', box)}
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 space-y-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div>{children}</div> : null}
        {/*
          The footer keeps the tone's full text colour: at 80% opacity the warning (3.7:1) and
          success (3.9:1) tones fell below WCAG AA 4.5:1 on their tinted backgrounds.
        */}
        {footer ? <p className="text-xs">{footer}</p> : null}
      </div>
    </div>
  );
}
