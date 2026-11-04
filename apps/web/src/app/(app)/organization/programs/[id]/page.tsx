import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { ProgramDetailView } from '@/components/organization/program-detail';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Program' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ProgramPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('organization.read') || !UUID.test(id)) return <NoAccess what="this program" />;
  return <ProgramDetailView id={id} />;
}
