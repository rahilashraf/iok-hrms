import type { Metadata } from 'next';
import { InvitationsView } from '@/components/admin/invitations-view';
import { NoAccess } from '@/components/admin/no-access';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Invitations' };

export default async function InvitationsPage() {
  const perms = await currentPermissions();
  if (!perms.hasOrg('users.manage')) return <NoAccess what="invitations" />;
  return <InvitationsView />;
}
