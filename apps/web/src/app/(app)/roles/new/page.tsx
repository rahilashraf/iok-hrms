import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { NewRole } from '@/components/admin/role-view';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'New custom role' };

export default async function NewRolePage() {
  const perms = await currentPermissions();
  // Defining roles is Owner-only (roles.manage is not delegable).
  if (!perms.hasOrg('roles.manage')) return <NoAccess what="creating roles" />;
  return <NewRole />;
}
