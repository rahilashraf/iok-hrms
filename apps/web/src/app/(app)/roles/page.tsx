import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { RolesList } from '@/components/admin/roles-list';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Roles & Permissions' };

export default async function RolesPage() {
  const perms = await currentPermissions();
  if (!perms.hasOrg('roles.read')) return <NoAccess what="roles and permissions" />;
  return <RolesList />;
}
