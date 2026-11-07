'use client';

import { FileUp, X } from 'lucide-react';
import { type DragEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cx } from '@/lib/cx';
import { ACCEPTED_FILE_TYPES, checkFile, formatBytes, MEDIA_TYPE_LABEL } from '@/lib/documents';

export interface PickedFile {
  readonly file: File;
  readonly mediaType: string;
}

/**
 * Choose one PDF, JPEG or PNG file (Batch 2.11). A real `<input type="file">` behind a labelled
 * button is the primary control (keyboard and screen reader); dropping a file on the area is
 * an equivalent shortcut. The file is checked at once (size, content signature) for quick
 * feedback only: the API checks it again in full and decides.
 */
export function FilePicker({
  value,
  onChange,
  error,
  disabled,
}: {
  value: PickedFile | null;
  onChange: (file: PickedFile | null) => void;
  error?: string | null;
  disabled?: boolean;
}) {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const choose = useRef<HTMLButtonElement>(null);
  const focusChoose = useRef(false);
  useEffect(() => {
    if (value === null && focusChoose.current) {
      focusChoose.current = false;
      choose.current?.focus();
    }
  }, [value]);
  const shown = problem ?? error ?? null;

  async function take(file: File | undefined) {
    if (!file) return;
    const check = await checkFile(file);
    if (!check.ok) {
      setProblem(check.message);
      onChange(null);
      // Let the same file be chosen again after it is fixed.
      if (input.current) input.current.value = '';
      return;
    }
    setProblem(null);
    onChange({ file, mediaType: check.mediaType });
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setOver(false);
    if (disabled) return;
    void take(event.dataTransfer.files[0]);
  }

  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium text-ink" id={`${inputId}-label`}>
        File (required)
      </p>
      {value ? (
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 rounded-control border border-line bg-canvas px-3 py-2">
          <div className="min-w-0">
            <p className="text-sm font-medium break-all text-ink">{value.file.name}</p>
            <p className="text-xs text-ink-muted">
              {MEDIA_TYPE_LABEL[value.mediaType] ?? value.mediaType} ·{' '}
              {formatBytes(value.file.size)}
            </p>
          </div>
          <Button
            variant="ghost"
            disabled={disabled}
            aria-label={`Change file (${value.file.name})`}
            onClick={() => {
              onChange(null);
              if (input.current) input.current.value = '';
              focusChoose.current = true;
            }}
          >
            <X aria-hidden className="size-4" />
            Change file
          </Button>
        </div>
      ) : (
        <div
          onDragOver={(event) => {
            event.preventDefault();
            if (!disabled) setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
          className={cx(
            'flex flex-col items-center gap-2 rounded-control border-2 border-dashed px-4 py-6 text-center transition-colors',
            over ? 'border-brand-600 bg-brand-50' : 'border-line bg-canvas',
          )}
        >
          <FileUp aria-hidden className="size-6 text-ink-subtle" />
          <Button
            ref={choose}
            variant="secondary"
            disabled={disabled}
            onClick={() => input.current?.click()}
            aria-describedby={`${hintId}${shown ? ` ${errorId}` : ''}`}
          >
            Choose a file
          </Button>
          <p id={hintId} className="text-xs text-ink-muted">
            PDF, JPEG or PNG, up to 10 MB. You can also drop a file here.
          </p>
        </div>
      )}
      <input
        ref={input}
        id={inputId}
        type="file"
        accept={ACCEPTED_FILE_TYPES}
        className="sr-only"
        tabIndex={-1}
        aria-labelledby={`${inputId}-label`}
        disabled={disabled}
        onChange={(event) => void take(event.target.files?.[0])}
      />
      {shown ? (
        <p id={errorId} role="alert" className="text-sm text-danger-700">
          {shown}
        </p>
      ) : null}
    </div>
  );
}
