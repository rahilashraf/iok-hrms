import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { UserDetailView } from '@/components/admin/user-detail';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'User details' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function UserPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // SELF-scoped users.read reaches only one's own account; the API decides per account.
  if (!perms.has('users.read') || !UUID.test(id)) return <NoAccess what="this account" />;
  return <UserDetailView id={id} />;
}
