import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { UsersDirectory } from '@/components/admin/users-directory';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Users' };

export default async function UsersPage() {
  const perms = await currentPermissions();
  // The directory is organisation-wide; SELF-scoped users.read only covers one's own account.
  if (!perms.hasOrg('users.read')) return <NoAccess what="the user directory" />;
  return (
    <Suspense fallback={<Spinner label="Loading users" />}>
      <UsersDirectory />
    </Suspense>
  );
}
