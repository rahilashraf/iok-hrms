import type { ReactNode } from 'react';

/** The card that frames every authentication step. */
export function AuthCard({
  title,
  description,
  children,
  footer,
}: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="rounded-card border border-line bg-surface p-6 shadow-card sm:p-8">
      <h1 className="text-xl font-semibold tracking-tight text-ink">{title}</h1>
      {description ? <div className="mt-1.5 text-sm text-ink-muted">{description}</div> : null}
      <div className="mt-6">{children}</div>
      {footer ? <div className="mt-6 border-t border-line pt-4 text-sm">{footer}</div> : null}
    </div>
  );
}
