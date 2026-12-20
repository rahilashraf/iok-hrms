'use client';

import { ATTENDANCE_ROUTES, attendancePolicySchema } from '@iok/contracts';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { useApiQuery } from '@/lib/use-api';
import { PolicyForm } from './policy-form';
import { PolicyReadError } from './policy-ui';
import { RecalculateForm } from './recalculate-form';

/** Loads the policy, then shows the new-revision form (`key` resets it after a reload). */
export function ReviseLoader({ id }: { id: string }) {
  const policy = useApiQuery(ATTENDANCE_ROUTES.policy(id), attendancePolicySchema);
  if (policy.error && !policy.loading) {
    return (
      <div className="space-y-5">
        <PageHeading title="New revision" />
        <PolicyReadError error={policy.error} onRetry={policy.reload} />
      </div>
    );
  }
  if (!policy.data || policy.loading) return <Spinner label="Loading the policy" />;
  return (
    <PolicyForm
      key={`${policy.data.id}:${policy.data.version}:${policy.loadedAt}`}
      policy={policy.data}
      onReload={policy.reload}
    />
  );
}

/** Loads the policy, then shows the recalculation form (`key` resets it after a reload). */
export function RecalculateLoader({ id }: { id: string }) {
  const policy = useApiQuery(ATTENDANCE_ROUTES.policy(id), attendancePolicySchema);
  if (policy.error && !policy.loading) {
    return (
      <div className="space-y-5">
        <PageHeading title="Recalculate" />
        <PolicyReadError error={policy.error} onRetry={policy.reload} />
      </div>
    );
  }
  if (!policy.data || policy.loading) return <Spinner label="Loading the policy" />;
  return (
    <RecalculateForm
      key={`${policy.data.id}:${policy.data.version}:${policy.loadedAt}`}
      policy={policy.data}
      onReload={policy.reload}
    />
  );
}
