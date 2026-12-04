import type { Metadata, Viewport } from 'next';
import { KioskApp } from '@/components/kiosk/kiosk-app';

/**
 * The attendance kiosk (Phase 4, Batch 4.7A; FRONTEND-AND-UX §4). A separate client class: no
 * application shell, no navigation and no user session. The tablet authenticates as a device
 * (signed requests) and each person identifies with their attendance number and PIN for one
 * short interaction; a PIN never creates a web session.
 */
export const metadata: Metadata = { title: 'Attendance kiosk' };

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#f5f6f8',
};

export default function KioskPage() {
  return <KioskApp />;
}
