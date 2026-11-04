import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { RoleView } from '@/components/admin/role-view';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Role' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function RolePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  if (!perms.hasOrg('roles.read') || !UUID.test(id)) return <NoAccess what="this role" />;
  return <RoleView id={id} />;
}
