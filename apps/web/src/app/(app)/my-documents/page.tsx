import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { MyDocumentsView } from '@/components/documents/report-views';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My documents' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request (/me/documents, SELF or wider).
  if (!perms.has('documents.read')) return <NoAccess what="documents" />;
  return <MyDocumentsView />;
}
