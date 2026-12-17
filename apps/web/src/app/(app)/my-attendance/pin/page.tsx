import type { Metadata } from 'next';
import { KioskPinForm } from '@/components/attendance/pin-form';

export const metadata: Metadata = { title: 'Kiosk PIN' };

/**
 * Self-service kiosk PIN (P4-D4). Any signed-in account may open it; the API requires a linked
 * Person with an attendance number and verifies the password and authenticator code itself.
 */
export default function Page() {
  return <KioskPinForm />;
}
