import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { MyRecord } from '@/components/workforce/my-record';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My record' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: /me/* decides (SELF or wider coverage of the linked Person; 404 unlinked).
  if (!perms.has('workforce.read')) return <NoAccess what="your record" />;
  return <MyRecord />;
}
