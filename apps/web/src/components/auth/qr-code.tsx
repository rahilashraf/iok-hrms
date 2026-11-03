'use client';

import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { Spinner } from '@/components/ui/feedback';

/**
 * QR code rendered in the browser from the provisioning URI the API returned. Nothing is
 * sent to a third party; the image is a data URL that exists only in this page.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void QRCode.toString(value, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      width: 192,
    }).then((svg) => {
      if (!cancelled) setSrc(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
    });
    return () => {
      cancelled = true;
    };
  }, [value]);
  return (
    <div
      data-secret="qr"
      className="flex size-48 items-center justify-center rounded-control border border-line bg-white p-2"
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- local data URL, not an optimisable asset
        <img src={src} alt={label} width={176} height={176} className="size-44" />
      ) : (
        <Spinner label="Preparing QR code" />
      )}
    </div>
  );
}
