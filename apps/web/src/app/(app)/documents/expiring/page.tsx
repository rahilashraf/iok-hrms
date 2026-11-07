import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { ExpiringView } from '@/components/documents/report-views';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Expiring documents' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API filters the report to what the caller's access covers.
  if (!perms.hasUnit('documents.read')) return <NoAccess what="the expiring documents report" />;
  return <ExpiringView />;
}
