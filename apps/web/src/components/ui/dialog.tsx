'use client';

import { X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { cx } from '@/lib/cx';

/**
 * Modal dialog on the native <dialog> element: the browser makes the page behind it inert,
 * traps focus, closes on Escape and returns focus to the opener. On small screens it fills
 * the width and scrolls inside.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  variant = 'dialog',
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** Action buttons, right-aligned (stacked on mobile). */
  footer?: ReactNode;
  size?: 'md' | 'lg';
  /**
   * Batch 3.6: `drawer` docks the same modal dialog to the right edge at full height (full
   * width on small screens). Focus handling is the native dialog's, as for `dialog`.
   */
  variant?: 'dialog' | 'drawer';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // A dialog removed while open (rendered only when needed) never gets the browser's own focus
  // restoration from close(): return focus to the control that opened it.
  useEffect(
    () => () => {
      const element = opener.current;
      if (element?.isConnected) element.focus();
    },
    [],
  );

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className={cx(
        variant === 'drawer'
          ? 'my-0 mr-0 ml-auto h-dvh max-h-dvh w-full max-w-xl overflow-hidden border-l border-line bg-surface p-0 text-ink shadow-popover backdrop:bg-ink/40'
          : 'm-auto max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] overflow-hidden rounded-card border border-line bg-surface p-0 text-ink shadow-popover backdrop:bg-ink/40',
        variant === 'dialog' && (size === 'lg' ? 'max-w-2xl' : 'max-w-lg'),
      )}
    >
      {open ? (
        <div
          className={cx(
            'flex flex-col',
            variant === 'drawer' ? 'h-dvh' : 'max-h-[calc(100dvh-2rem)]',
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold text-ink">
                {title}
              </h2>
              {description ? (
                <p id={descriptionId} className="mt-0.5 text-sm text-ink-muted">
                  {description}
                </p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="-mr-2 -mt-1 inline-flex size-10 shrink-0 items-center justify-center rounded-control text-ink-muted hover:bg-canvas hover:text-ink"
            >
              <X aria-hidden className="size-5" />
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">{children}</div>
          {footer ? (
            <div className="flex flex-col-reverse gap-2 border-t border-line bg-surface-muted px-5 py-3 sm:flex-row sm:justify-end">
              {footer}
            </div>
          ) : null}
        </div>
      ) : null}
    </dialog>
  );
}
