import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AuditLogView } from '@/components/admin/audit-log-view';
import { NoAccess } from '@/components/admin/no-access';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Audit log' };

export default async function AuditPage() {
  const perms = await currentPermissions();
  // Its own permission (decision Q3); the API enforces it on every request.
  if (!perms.hasOrg('audit.read')) return <NoAccess what="the audit log" />;
  return (
    <Suspense fallback={<Spinner label="Loading audit log" />}>
      <AuditLogView />
    </Suspense>
  );
}
