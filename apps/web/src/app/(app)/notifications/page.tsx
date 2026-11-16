import type { Metadata } from 'next';
import { NotificationCentre } from '@/components/notifications/notifications';

export const metadata: Metadata = { title: 'Notifications' };

/** Self-service: any signed-in account; the API answers for the linked Person only. */
export default function Page() {
  return <NotificationCentre />;
}
